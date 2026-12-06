use super::*;

fn check(filter: ImageFilter) -> Result<CheckedFilter, String> {
    filter.check().map_err(|error| error.to_string())
}

#[test]
fn an_empty_filter_keeps_everything() {
    let checked = ImageFilter::default().check().unwrap();
    assert!(checked.is_empty());
    assert_eq!(checked.condition(), "1");
    assert!(checked.bind([]).is_empty());
    // Empty values mean no criterion either.
    let checked = check(ImageFilter {
        name: Some(String::new()),
        extensions: Some(Vec::new()),
        ..ImageFilter::default()
    })
    .unwrap();
    assert!(checked.is_empty());
}

#[test]
fn the_wire_shape_is_camel_case_with_optional_fields() {
    let filter: ImageFilter = serde_json::from_str(
        r#"{"dateTaken":"present","takenFrom":"2024-01-01","takenTo":"2024-12-31",
            "minSize":10,"maxSize":20,"name":"IMG*","extensions":["jpg","PNG"]}"#,
    )
    .unwrap();
    assert_eq!(filter.date_taken, DateTaken::Present);
    assert_eq!(filter.taken_from.as_deref(), Some("2024-01-01"));
    assert_eq!(filter.taken_to.as_deref(), Some("2024-12-31"));
    assert_eq!((filter.min_size, filter.max_size), (Some(10), Some(20)));
    assert_eq!(filter.name.as_deref(), Some("IMG*"));
    assert_eq!(filter.extensions.as_deref().map(<[_]>::len), Some(2));

    let empty: ImageFilter = serde_json::from_str("{}").unwrap();
    assert_eq!(empty, ImageFilter::default());
    let nulls: ImageFilter =
        serde_json::from_str(r#"{"takenFrom":null,"name":null,"extensions":null}"#).unwrap();
    assert_eq!(nulls, ImageFilter::default());
    assert!(serde_json::from_str::<ImageFilter>(r#"{"dateTaken":"sometimes"}"#).is_err());
}

#[test]
fn days_are_strict_calendar_days() {
    for good in ["2024-02-29", "0001-01-01", "9999-12-31", "2024-07-14"] {
        assert_eq!(parse_day("takenFrom", good).unwrap(), good);
    }
    for bad in [
        "",
        "2024-7-14",
        "2024-07-14T00:00:00",
        "2023-02-29",
        "2024-13-01",
        "2024-00-10",
        "2024-04-31",
        "0000-01-01",
        "2024/07/14",
        "20240714",
        "2024-07-1x",
        "+024-07-14",
        "２０２４-07-14",
        "2024-07-1\u{e9}",
    ] {
        assert!(parse_day("takenFrom", bad).is_err(), "{bad:?}");
    }
}

#[test]
fn impossible_filters_are_refused() {
    let refused = |filter: ImageFilter| check(filter).unwrap_err();
    assert!(
        refused(ImageFilter {
            taken_from: Some("2024-02-30".into()),
            ..ImageFilter::default()
        })
        .contains("takenFrom")
    );
    assert!(
        refused(ImageFilter {
            taken_to: Some("tomorrow".into()),
            ..ImageFilter::default()
        })
        .contains("takenTo")
    );
    assert!(
        refused(ImageFilter {
            taken_from: Some("2024-03-02".into()),
            taken_to: Some("2024-03-01".into()),
            ..ImageFilter::default()
        })
        .contains("after")
    );
    assert!(
        refused(ImageFilter {
            min_size: Some(-1),
            ..ImageFilter::default()
        })
        .contains("negative")
    );
    assert!(
        refused(ImageFilter {
            max_size: Some(-5),
            ..ImageFilter::default()
        })
        .contains("maxSize")
    );
    assert!(
        refused(ImageFilter {
            min_size: Some(11),
            max_size: Some(10),
            ..ImageFilter::default()
        })
        .contains("over")
    );
    assert!(
        refused(ImageFilter {
            name: Some("x".repeat(MAX_NAME_PATTERN_CHARS + 1)),
            ..ImageFilter::default()
        })
        .contains("at most")
    );
    assert!(
        refused(ImageFilter {
            name: Some("a\u{0}b".into()),
            ..ImageFilter::default()
        })
        .contains("control")
    );
    assert!(
        refused(ImageFilter {
            extensions: Some(vec!["jpg".into(); MAX_EXTENSIONS + 1]),
            ..ImageFilter::default()
        })
        .contains("at most")
    );
    for bad in [
        "",
        ".jpg",
        "tar.gz",
        "a/b",
        "a\\b",
        "j g",
        "j\tg",
        "\u{0}",
        &"x".repeat(33),
    ] {
        assert!(
            refused(ImageFilter {
                extensions: Some(vec![bad.into()]),
                ..ImageFilter::default()
            })
            .contains("extension"),
            "{bad:?}"
        );
    }
}

#[test]
fn the_limits_themselves_are_allowed() {
    let filter = ImageFilter {
        name: Some("x".repeat(MAX_NAME_PATTERN_CHARS)),
        extensions: Some(
            (0..MAX_EXTENSIONS)
                .map(|n| format!("e{n}"))
                .chain(["x".repeat(MAX_EXTENSION_CHARS)])
                .take(MAX_EXTENSIONS)
                .collect(),
        ),
        min_size: Some(0),
        max_size: Some(0),
        taken_from: Some("2024-01-01".into()),
        taken_to: Some("2024-01-01".into()),
        ..ImageFilter::default()
    };
    assert!(filter.check().is_ok());
    // Characters, not bytes: 255 two-byte characters are fine.
    assert!(
        ImageFilter {
            name: Some("\u{e9}".repeat(MAX_NAME_PATTERN_CHARS)),
            ..ImageFilter::default()
        }
        .check()
        .is_ok()
    );
}

#[test]
fn the_condition_has_one_placeholder_per_value_and_nothing_of_the_input() {
    let checked = ImageFilter {
        date_taken: DateTaken::Present,
        taken_from: Some("2024-01-01".into()),
        taken_to: Some("2024-02-01".into()),
        min_size: Some(1),
        max_size: Some(2),
        name: Some("'; DROP TABLE images; --".into()),
        extensions: Some(vec!["jpg".into(), "PNG".into(), "jpg".into()]),
    }
    .check()
    .unwrap();
    assert_eq!(
        checked.condition().matches('?').count(),
        checked.bind([]).len()
    );
    // The extension is listed once, folded.
    assert_eq!(checked.bind([]).len(), 2 + 2 + 1 + 2);
    assert!(!checked.condition().contains("DROP"));
    assert!(
        checked
            .condition()
            .starts_with("i.date_taken IS NOT NULL AND ")
    );
    assert_eq!(
        checked.bind([Value::Integer(7)]).last(),
        Some(&Value::Integer(7))
    );
}

#[test]
fn a_pattern_becomes_a_glob_of_folded_characters() {
    let glob = |pattern: &str| glob_of(pattern).unwrap();
    assert_eq!(glob("IMG*WA*jpg"), "img*wa*jpg");
    assert_eq!(glob("*Holiday*"), "*holiday*");
    assert_eq!(glob("a**b***c"), "a*b*c");
    assert_eq!(glob("a?b"), "a?b");
    assert_eq!(glob("100%_done"), "100%_done");
    assert_eq!(glob("a[b]c"), "a[[]b]c");
    assert_eq!(glob("[[]"), "[[][[]]");
    assert_eq!(glob(r"a\b"), r"a\b");
    assert_eq!(glob("\u{c9}COLE*"), "\u{e9}cole*");
}

#[test]
fn a_path_gives_a_folded_name_and_extension() {
    let parts = |path: &str| file_name_parts(path);
    assert_eq!(
        parts(r"C:\Photos\IMG_001.JPG"),
        ("img_001.jpg".into(), Some("jpg".into()))
    );
    assert_eq!(parts("/home/a/B.Png"), ("b.png".into(), Some("png".into())));
    assert_eq!(parts("a.tar.gz"), ("a.tar.gz".into(), Some("gz".into())));
    assert_eq!(parts("noext"), ("noext".into(), None));
    assert_eq!(parts(".hidden"), (".hidden".into(), None));
    assert_eq!(parts(r"C:\d.d\.hidden"), (".hidden".into(), None));
    assert_eq!(parts(r"C:\d.jpg\noext"), ("noext".into(), None));
    assert_eq!(parts("a."), ("a.".into(), None));
    assert_eq!(parts("..jpg"), ("..jpg".into(), Some("jpg".into())));
    assert_eq!(
        parts("C:\\Fotos\\\u{c9}T\u{c9}.JPG"),
        ("\u{e9}t\u{e9}.jpg".into(), Some("jpg".into()))
    );
    assert_eq!(parts(""), (String::new(), None));
}

#[test]
fn folding_is_one_character_for_one_and_ignores_the_neighbours() {
    assert_eq!(fold("\u{c9}A\u{3a3}"), "\u{e9}a\u{3c3}");
    // The sigma never turns into the final form, so a piece of pattern folds like the name.
    assert_eq!(fold("\u{39f}\u{3a3}"), "\u{3bf}\u{3c3}");
    // Its lower case is two characters: kept.
    assert_eq!(fold("\u{130}"), "\u{130}");
    assert_eq!(fold("\u{130}").chars().count(), 1);
}

// --- The filter on the index ----------------------------------------------------------------

use rusqlite::Connection;

use crate::library::index::{
    BACKFILL_CHUNK, COLUMNS, FROM_IMAGES, ImageData, IndexStore, MIGRATIONS, SCHEMA_VERSION,
    SortKey, index_path,
};

/// A temporary index with the images of [`populate`].
struct Library {
    _tmp: tempfile::TempDir,
    store: IndexStore,
}

fn image(path: &str, size: u64, date: Option<&str>) -> ImageData {
    ImageData {
        path: path.to_string(),
        size,
        mtime_ns: 1,
        date_taken: date.map(str::to_string),
        ..ImageData::default()
    }
}

/// Twelve images, `a` to `l`: names with every kind of character the pattern treats as itself,
/// mixed case, accents, dates with and without an offset, and two folders whose names would match
/// a pattern that looked at folders. Returns their ids in that order.
fn populate(store: &IndexStore) -> Vec<i64> {
    let mut hashed = image(
        r"C:\p\IMG-20240101-WA0001.jpg",
        100,
        Some("2024-01-01T10:00:00"),
    );
    hashed.dhash = Some(7);
    let mut broken = image(r"C:\p\100x_done.jpeg", 500, None);
    broken.error = Some("decode: broken".into());
    let images = [
        hashed,
        image(
            r"C:\p\IMG-20240215-WA0002.JPG",
            2000,
            Some("2024-02-15T23:59:59+02:00"),
        ),
        image(r"C:\p\holiday\beach.png", 3000, Some("2023-07-14T08:00:00")),
        image(r"C:\p\Holiday Beach.PNG", 40, None),
        image(r"C:\p\100%_done.jpeg", 500, Some("2024-03-01T00:00:00")),
        broken,
        image("C:\\p\\\u{c9}t\u{e9}.jpg", 10, Some("2024-12-31T23:00:00")),
        image(r"C:\p\ete.jpg", 10, Some("2024-12-31T00:00:00")),
        image(r"C:\p\noext", 5, None),
        image(r"C:\holiday\x.tif", 60, Some("2022-01-01T00:00:00")),
        image(r"C:\p\[x].webp", 70, Some("2024-02-29T12:00:00")),
        image(r"C:\p\a.b.TIFF", 1, None),
    ];
    images
        .iter()
        .map(|data| store.upsert(data).unwrap())
        .collect()
}

fn library() -> (Library, Vec<i64>) {
    let tmp = tempfile::tempdir().unwrap();
    let store = IndexStore::open_in(&tmp.path().join("cache")).unwrap();
    let ids = populate(&store);
    (Library { _tmp: tmp, store }, ids)
}

/// The letters `a` to `l` of the images with these ids.
fn letters(all: &[i64], ids: &[i64]) -> String {
    ids.iter()
        .map(|id| {
            let n = all.iter().position(|candidate| candidate == id).unwrap();
            char::from(b'a' + u8::try_from(n).unwrap())
        })
        .collect()
}

/// The letters of the images that pass the filter, in the order of `sort`.
fn pass(library: &Library, all: &[i64], sort: SortKey, filter: &ImageFilter) -> String {
    let checked = filter.check().unwrap();
    let ids: Vec<i64> = library
        .store
        .list_matching(sort, &checked, 0, 1000)
        .unwrap()
        .into_iter()
        .map(|record| record.id)
        .collect();
    letters(all, &ids)
}

/// The letters of the images that pass the filter, in alphabetical order (what a criterion keeps).
fn kept(library: &Library, all: &[i64], filter: &ImageFilter) -> String {
    let mut letters: Vec<char> = pass(library, all, SortKey::Path, filter).chars().collect();
    letters.sort_unstable();
    letters.into_iter().collect()
}

fn named(pattern: &str) -> ImageFilter {
    ImageFilter {
        name: Some(pattern.to_string()),
        ..ImageFilter::default()
    }
}

fn with_extensions(extensions: &[&str]) -> ImageFilter {
    ImageFilter {
        extensions: Some(extensions.iter().map(|e| e.to_string()).collect()),
        ..ImageFilter::default()
    }
}

fn days(from: Option<&str>, to: Option<&str>) -> ImageFilter {
    ImageFilter {
        taken_from: from.map(str::to_string),
        taken_to: to.map(str::to_string),
        ..ImageFilter::default()
    }
}

fn sizes(min: Option<i64>, max: Option<i64>) -> ImageFilter {
    ImageFilter {
        min_size: min,
        max_size: max,
        ..ImageFilter::default()
    }
}

#[test]
fn no_criterion_keeps_every_image_in_the_order_of_the_unfiltered_reads() {
    let (library, ids) = library();
    for sort in [SortKey::Path, SortKey::DateTaken, SortKey::Cluster] {
        let plain: Vec<i64> = library
            .store
            .list(sort, 0, 100)
            .unwrap()
            .into_iter()
            .map(|record| record.id)
            .collect();
        assert_eq!(plain.len(), ids.len());
        for filter in [ImageFilter::default(), named(""), with_extensions(&[])] {
            let checked = filter.check().unwrap();
            let filtered: Vec<i64> = library
                .store
                .list_matching(sort, &checked, 0, 100)
                .unwrap()
                .into_iter()
                .map(|record| record.id)
                .collect();
            assert_eq!(filtered, plain);
        }
    }
}

#[test]
fn the_date_taken_can_be_present_or_absent() {
    let (library, ids) = library();
    let presence = |date_taken| ImageFilter {
        date_taken,
        ..ImageFilter::default()
    };
    assert_eq!(
        kept(&library, &ids, &presence(DateTaken::Any)),
        "abcdefghijkl"
    );
    assert_eq!(
        kept(&library, &ids, &presence(DateTaken::Present)),
        "abceghjk"
    );
    assert_eq!(kept(&library, &ids, &presence(DateTaken::Absent)), "dfil");
}

#[test]
fn the_date_range_is_made_of_whole_days_both_inclusive_on_the_day_written() {
    let (library, ids) = library();
    let kept = |filter: ImageFilter| kept(&library, &ids, &filter);
    // The 15th at 23:59:59+02:00 is the 15th: the offset is not applied.
    assert_eq!(kept(days(Some("2024-02-15"), Some("2024-02-15"))), "b");
    assert_eq!(kept(days(Some("2024-02-16"), Some("2024-02-28"))), "");
    assert_eq!(kept(days(Some("2024-02-15"), Some("2024-03-01"))), "bek");
    assert_eq!(kept(days(Some("2024-01-01"), None)), "abeghk");
    assert_eq!(kept(days(None, Some("2023-12-31"))), "cj");
    // The last second of a day belongs to it, and so does midnight.
    assert_eq!(kept(days(Some("2024-12-31"), Some("2024-12-31"))), "gh");
    assert_eq!(kept(days(Some("2024-03-01"), Some("2024-03-01"))), "e");
    // Any bound leaves the images without a date out, a very wide one included.
    assert_eq!(kept(days(Some("0001-01-01"), None)), "abceghjk");
    assert_eq!(kept(days(None, Some("9999-12-31"))), "abceghjk");
    // ...which contradicts "absent": nothing passes, and it is not an error.
    let contradiction = ImageFilter {
        date_taken: DateTaken::Absent,
        ..days(Some("2000-01-01"), None)
    };
    assert_eq!(kept(contradiction), "");
    let both = ImageFilter {
        date_taken: DateTaken::Present,
        ..days(Some("2024-01-01"), Some("2024-02-15"))
    };
    assert_eq!(kept(both), "ab");
}

#[test]
fn the_size_range_is_inclusive() {
    let (library, ids) = library();
    let kept = |filter: ImageFilter| kept(&library, &ids, &filter);
    assert_eq!(kept(sizes(Some(500), None)), "bcef");
    assert_eq!(kept(sizes(None, Some(10))), "ghil");
    assert_eq!(kept(sizes(Some(500), Some(500))), "ef");
    assert_eq!(kept(sizes(Some(0), Some(0))), "");
    assert_eq!(kept(sizes(Some(0), None)), "abcdefghijkl");
    assert_eq!(kept(sizes(Some(2001), Some(2999))), "");
    assert_eq!(kept(sizes(None, Some(i64::MAX))), "abcdefghijkl");
}

#[test]
fn a_name_pattern_is_the_whole_file_name_with_two_wildcards() {
    let (library, ids) = library();
    let kept = |pattern: &str| kept(&library, &ids, &named(pattern));
    // The example of the ticket, whatever the case of the name or of the pattern.
    assert_eq!(kept("IMG*WA*jpg"), "ab");
    assert_eq!(kept("img*wa*JPG"), "ab");
    assert_eq!(kept("IMG-20240101-WA0001.jpg"), "a");
    // Whole name: no wildcard, no partial match.
    assert_eq!(kept("holiday"), "");
    assert_eq!(kept("jpg"), "");
    assert_eq!(kept("IMG"), "");
    assert_eq!(kept("*holiday*"), "d");
    assert_eq!(kept("holiday*"), "d");
    assert_eq!(kept("*beach*"), "cd");
    // The folders are not part of the name: `p` and `holiday` are folders of `i`, `c` and `j`.
    assert_eq!(kept("*p*"), "abcdefghk");
    assert_eq!(kept("x*"), "j");
    assert_eq!(kept("*\\*"), "");
    assert_eq!(kept("*C:*"), "");
    assert_eq!(kept("*x.tif"), "j");
    // `?` is exactly one character, `*` any run (also none), several of them, collapsed or not.
    assert_eq!(kept("?????"), "ij");
    assert_eq!(kept("noex?"), "i");
    assert_eq!(kept("noex??"), "");
    assert_eq!(kept("noex"), "");
    assert_eq!(kept("noext*"), "i");
    assert_eq!(kept("?"), "");
    assert_eq!(kept("*.png"), "cd");
    assert_eq!(kept("**.png"), "cd");
    assert_eq!(kept("*e*a*.*"), "cd");
    assert_eq!(kept("*"), "abcdefghijkl");
    assert_eq!(kept("***"), "abcdefghijkl");
    // No match at all.
    assert_eq!(kept("zzz*"), "");
    assert_eq!(kept("*zzz"), "");
}

#[test]
fn percent_underscore_brackets_and_backslash_are_ordinary_characters_in_a_pattern() {
    let (library, ids) = library();
    let kept = |pattern: &str| kept(&library, &ids, &named(pattern));
    // `%` and `_` are what they say: a LIKE would have matched `100x_done.jpeg` with the first.
    assert_eq!(kept("100%_done.jpeg"), "e");
    assert_eq!(kept("100x_done.jpeg"), "f");
    assert_eq!(kept("100_done.jpeg"), "");
    assert_eq!(kept("*%*"), "e");
    assert_eq!(kept("*_done*"), "ef");
    assert_eq!(kept("100?_done.jpeg"), "ef");
    assert_eq!(kept("%"), "");
    assert_eq!(kept("_"), "");
    assert_eq!(kept("%*"), "");
    // `[` is a character of the name too (GLOB would make a set of it).
    assert_eq!(kept("[x].webp"), "k");
    assert_eq!(kept("[x]*"), "k");
    assert_eq!(kept("[*"), "k");
    assert_eq!(kept("*]*"), "k");
    assert_eq!(kept("[a-z]*"), "");
    assert_eq!(kept("x.webp"), "");
    assert_eq!(kept("?x?.webp"), "k");
    // No escape character: a backslash is a backslash, and no name has one.
    assert_eq!(kept("100\\%_done.jpeg"), "");
    assert_eq!(kept("100\\*"), "");
}

#[test]
fn a_name_pattern_folds_the_case_of_accented_letters_too() {
    let (library, ids) = library();
    let kept = |pattern: &str| kept(&library, &ids, &named(pattern));
    // `Été.jpg` is `g`, `ete.jpg` is `h`: an accent is not a case.
    assert_eq!(kept("\u{c9}t\u{e9}.jpg"), "g");
    assert_eq!(kept("\u{e9}T\u{c9}.JPG"), "g");
    assert_eq!(kept("\u{e9}t\u{e9}*"), "g");
    assert_eq!(kept("ETE.JPG"), "h");
    assert_eq!(kept("?t?.jpg"), "gh");
    assert_eq!(kept("?te.jpg"), "h");
    assert_eq!(kept("*\u{c9}*"), "g");
    // One character is one character, accented or not.
    assert_eq!(kept("???.jpg"), "gh");
    assert_eq!(kept("??.jpg"), "");
}

#[test]
fn the_extension_is_one_of_the_listed_ones_whatever_the_case() {
    let (library, ids) = library();
    let kept = |extensions: &[&str]| kept(&library, &ids, &with_extensions(extensions));
    assert_eq!(kept(&["jpg"]), "abgh");
    assert_eq!(kept(&["JPG"]), "abgh");
    assert_eq!(kept(&["Png", "TIF"]), "cdj");
    assert_eq!(kept(&["jpeg", "webp"]), "efk");
    // The last dot segment: `a.b.TIFF` is `tiff`, not `b.tiff`, and not `tif`.
    assert_eq!(kept(&["tiff"]), "l");
    assert_eq!(kept(&["tif"]), "j");
    // A name without a dot has no extension: it is in no list.
    assert_eq!(kept(&["noext"]), "");
    assert_eq!(kept(&["jpg", "jpg", "JPG"]), "abgh");
    assert_eq!(kept(&["gif"]), "");
    assert_eq!(kept(&[]), "abcdefghijkl");
}

#[test]
fn the_criteria_combine_with_and() {
    let (library, ids) = library();
    let all = ImageFilter {
        date_taken: DateTaken::Present,
        taken_from: Some("2024-01-01".into()),
        taken_to: Some("2024-12-31".into()),
        min_size: Some(100),
        max_size: Some(2000),
        name: Some("img*".into()),
        extensions: Some(vec!["jpg".into(), "png".into()]),
    };
    assert_eq!(kept(&library, &ids, &all), "ab");
    for (changed, expected) in [
        (
            ImageFilter {
                max_size: Some(1999),
                ..all.clone()
            },
            "a",
        ),
        (
            ImageFilter {
                taken_to: Some("2024-02-14".into()),
                ..all.clone()
            },
            "a",
        ),
        (
            ImageFilter {
                extensions: Some(vec!["png".into()]),
                ..all.clone()
            },
            "",
        ),
        (
            ImageFilter {
                name: Some("*0002*".into()),
                ..all.clone()
            },
            "b",
        ),
        (
            ImageFilter {
                date_taken: DateTaken::Absent,
                ..all.clone()
            },
            "",
        ),
    ] {
        assert_eq!(kept(&library, &ids, &changed), expected);
    }
    // Pairs of criteria.
    let name_and_size = ImageFilter {
        name: Some("*.jp*".into()),
        min_size: Some(500),
        ..ImageFilter::default()
    };
    assert_eq!(kept(&library, &ids, &name_and_size), "bef");
    let extensions_and_date = ImageFilter {
        extensions: Some(vec!["jpeg".into(), "tiff".into(), "webp".into()]),
        date_taken: DateTaken::Absent,
        ..ImageFilter::default()
    };
    assert_eq!(kept(&library, &ids, &extensions_and_date), "fl");
}

/// The filters the next tests run through every order.
fn some_filters() -> Vec<ImageFilter> {
    vec![
        ImageFilter::default(),
        named("*e*"),
        named("?????"),
        named("zzz"),
        with_extensions(&["jpg", "jpeg", "tif"]),
        sizes(Some(40), Some(2000)),
        days(Some("2024-01-01"), None),
        ImageFilter {
            date_taken: DateTaken::Absent,
            ..ImageFilter::default()
        },
        ImageFilter {
            date_taken: DateTaken::Present,
            name: Some("*.*".into()),
            extensions: Some(vec!["jpg".into(), "png".into(), "webp".into()]),
            min_size: Some(10),
            ..ImageFilter::default()
        },
    ]
}

#[test]
fn list_ids_position_stats_and_the_matching_ids_agree_on_every_order() {
    let (library, ids) = library();
    let store = &library.store;
    // Clusters, so that the cluster order is not the path order.
    store.create_cluster(&[ids[10], ids[0], ids[4]]).unwrap();
    store.create_cluster(&[ids[2], ids[3]]).unwrap();
    for sort in [SortKey::Path, SortKey::DateTaken, SortKey::Cluster] {
        let whole: Vec<i64> = store
            .list(sort, 0, 100)
            .unwrap()
            .into_iter()
            .map(|record| record.id)
            .collect();
        for filter in some_filters() {
            let checked = filter.check().unwrap();
            let listed: Vec<i64> = store
                .list_matching(sort, &checked, 0, 100)
                .unwrap()
                .into_iter()
                .map(|record| record.id)
                .collect();
            let matching = store.matching_ids(&checked).unwrap();
            // The filter removes images and never reorders the others.
            let expected: Vec<i64> = whole
                .iter()
                .copied()
                .filter(|id| matching.contains(id))
                .collect();
            assert_eq!(listed, expected, "{sort:?} {filter:?}");
            assert_eq!(matching.len(), listed.len());

            // The ranges of ids are the same images in the same order.
            let ranged: Vec<i64> = store
                .list_sizes_matching(sort, &checked, 0, 100)
                .unwrap()
                .into_iter()
                .map(|(id, _)| id)
                .collect();
            assert_eq!(ranged, listed, "{sort:?} {filter:?}");
            // `offset` and `limit` count filtered images: pages of two make the whole list.
            let mut paged = Vec::new();
            let mut paged_ids = Vec::new();
            for offset in (0..listed.len() as u64 + 2).step_by(2) {
                paged.extend(
                    store
                        .list_matching(sort, &checked, offset, 2)
                        .unwrap()
                        .into_iter()
                        .map(|record| record.id),
                );
                paged_ids.extend(
                    store
                        .list_sizes_matching(sort, &checked, offset, 2)
                        .unwrap()
                        .into_iter()
                        .map(|(id, _)| id),
                );
            }
            assert_eq!(paged, listed);
            assert_eq!(paged_ids, listed);
            // The position of an image is its offset; an image that is out has none.
            for id in &ids {
                let position = store.position_matching(sort, &checked, *id).unwrap();
                assert_eq!(
                    position,
                    listed
                        .iter()
                        .position(|candidate| candidate == id)
                        .map(|n| n as u64),
                    "{sort:?} {filter:?}"
                );
            }
            // The counts are those of the same set, next to the size of the library.
            let stats = store.stats(&checked).unwrap();
            assert_eq!(stats.total, listed.len() as u64);
            assert_eq!(stats.library_total, ids.len() as u64);
        }
    }
}

#[test]
fn the_stats_count_the_filtered_images_and_the_whole_library() {
    let (library, ids) = library();
    let store = &library.store;
    let whole = store.stats(&CheckedFilter::none()).unwrap();
    // `a` has a perceptual hash and `f` an error.
    assert_eq!(
        (whole.total, whole.failed, whole.hashed, whole.library_total),
        (12, 1, 1, 12)
    );
    let counts = store.counts().unwrap();
    assert_eq!((counts.total, counts.failed, counts.hashed), (12, 1, 1));

    let stats = |filter: &ImageFilter| {
        let stats = store.stats(&filter.check().unwrap()).unwrap();
        (stats.total, stats.failed, stats.hashed, stats.library_total)
    };
    // Only the images that pass are counted as failed or hashed; the library is still 12.
    assert_eq!(stats(&with_extensions(&["jpeg"])), (2, 1, 0, 12));
    assert_eq!(stats(&named("IMG*")), (2, 0, 1, 12));
    assert_eq!(stats(&named("zzz")), (0, 0, 0, 12));
    // The removed images are in neither number, and come back with the undo.
    let removal = store.exclude_images(&[ids[0], ids[5]]).unwrap().unwrap();
    assert_eq!(stats(&named("IMG*")), (1, 0, 0, 10));
    store.restore_removal(removal.id).unwrap();
    assert_eq!(stats(&named("IMG*")), (2, 0, 1, 12));
    // The wire shape.
    assert_eq!(
        serde_json::to_value(store.stats(&named("IMG*").check().unwrap()).unwrap()).unwrap(),
        serde_json::json!({ "total": 2, "failed": 0, "hashed": 1, "libraryTotal": 12 })
    );
}

#[test]
fn removed_images_stay_out_of_every_filtered_read_until_the_undo() {
    let (library, ids) = library();
    let store = &library.store;
    let filter = with_extensions(&["jpg"]);
    let checked = filter.check().unwrap();
    assert_eq!(kept(&library, &ids, &filter), "abgh");
    let removal = store.exclude_images(&[ids[1], ids[6]]).unwrap().unwrap();
    assert_eq!(kept(&library, &ids, &filter), "ah");
    assert_eq!(store.matching_ids(&checked).unwrap().len(), 2);
    assert_eq!(
        store
            .position_matching(SortKey::Path, &checked, ids[1])
            .unwrap(),
        None
    );
    assert!(
        store
            .list_sizes_matching(SortKey::Path, &checked, 0, 10)
            .unwrap()
            .iter()
            .all(|(id, _)| *id != ids[1] && *id != ids[6])
    );
    store.restore_removal(removal.id).unwrap();
    assert_eq!(kept(&library, &ids, &filter), "abgh");
}

#[test]
fn the_extensions_of_the_library_are_counted_by_extension_without_the_removed_images() {
    let (library, ids) = library();
    let store = &library.store;
    let listed = |store: &IndexStore| -> Vec<(String, u64)> {
        store
            .extension_counts()
            .unwrap()
            .into_iter()
            .map(|entry| (entry.extension, entry.count))
            .collect()
    };
    let expected = |pairs: &[(&str, u64)]| -> Vec<(String, u64)> {
        pairs.iter().map(|(e, n)| (e.to_string(), *n)).collect()
    };
    // `noext` has none and is not listed; `JPG`, `PNG`, `TIFF` are listed in lower case.
    assert_eq!(
        listed(store),
        expected(&[
            ("jpeg", 2),
            ("jpg", 4),
            ("png", 2),
            ("tif", 1),
            ("tiff", 1),
            ("webp", 1)
        ])
    );
    let removal = store
        .exclude_images(&[ids[0], ids[1], ids[10]])
        .unwrap()
        .unwrap();
    assert_eq!(
        listed(store),
        expected(&[("jpeg", 2), ("jpg", 2), ("png", 2), ("tif", 1), ("tiff", 1)])
    );
    store.restore_removal(removal.id).unwrap();
    assert_eq!(listed(store).len(), 6);
    assert_eq!(
        serde_json::to_value(&store.extension_counts().unwrap()[0]).unwrap(),
        serde_json::json!({ "extension": "jpeg", "count": 2 })
    );
    // An empty index lists nothing.
    let empty = tempfile::tempdir().unwrap();
    let store = IndexStore::open_in(&empty.path().join("cache")).unwrap();
    assert!(store.extension_counts().unwrap().is_empty());
}

#[test]
fn a_pattern_is_data_never_sql() {
    let (library, ids) = library();
    for pattern in ["'; DROP TABLE images; --", "\" OR 1=1 --", "%' OR '1'='1"] {
        let checked = named(pattern).check().unwrap();
        assert!(library.store.matching_ids(&checked).unwrap().is_empty());
    }
    // An extension too.
    let checked = with_extensions(&["jpg'OR'1'='1"]).check().unwrap();
    assert!(library.store.matching_ids(&checked).unwrap().is_empty());
    assert_eq!(library.store.count().unwrap(), ids.len() as u64);
}

#[test]
fn a_filtered_read_probes_the_exclusions_and_builds_no_index_of_its_own() {
    let (library, _) = library();
    let checked = ImageFilter {
        name: Some("*e*".into()),
        extensions: Some(vec!["jpg".into()]),
        min_size: Some(1),
        taken_from: Some("2000-01-01".into()),
        ..ImageFilter::default()
    }
    .check()
    .unwrap();
    let condition = checked.condition();
    let order = SortKey::Path.order_by();
    let page = format!(
        "SELECT {COLUMNS} FROM {FROM_IMAGES} WHERE {condition} ORDER BY {order} LIMIT ? OFFSET ?"
    );
    let ids = format!("SELECT i.id FROM {FROM_IMAGES} WHERE {condition}");
    for (sql, extra) in [
        (page, vec![Value::Integer(5), Value::Integer(0)]),
        (ids, Vec::new()),
    ] {
        let mut statement = library
            .store
            .conn
            .prepare(&format!("EXPLAIN QUERY PLAN {sql}"))
            .unwrap();
        let plan = statement
            .query_map(rusqlite::params_from_iter(checked.bind(extra)), |row| {
                row.get::<_, String>(3)
            })
            .unwrap()
            .map(Result::unwrap)
            .collect::<Vec<_>>()
            .join("\n");
        assert!(!plan.contains("AUTOMATIC"), "{plan}");
        assert!(plan.contains("x USING PRIMARY KEY"), "{plan}");
    }
}

#[test]
fn a_version_4_index_is_migrated_to_version_5_with_its_names_and_extensions() {
    let tmp = tempfile::tempdir().unwrap();
    let path = tmp.path().join("index.db");
    // More rows than two chunks of the backfill, and a few with names of every kind.
    let total = BACKFILL_CHUNK * 2 + 17;
    {
        let conn = Connection::open(&path).unwrap();
        for migration in &MIGRATIONS[..4] {
            conn.execute_batch(migration).unwrap();
        }
        conn.execute_batch(&format!(
            "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < {total}) \
             INSERT INTO images (path, size, mtime_ns, thumbnail, dhash, scanned_at, content_hash) \
             SELECT 'C:\\bulk\\Photo' || i || '.JPG', i, 1, 't' || i || '.jpg', i, \
                    '2024-01-01T00:00:00Z', 'hash' || i FROM n; \
             INSERT INTO images (path, size, mtime_ns, scanned_at) VALUES \
                 ('C:\\p\\\u{c9}t\u{e9}.PNG', 1, 1, '2024-01-01T00:00:00Z'), \
                 ('C:\\p\\noext', 1, 1, '2024-01-01T00:00:00Z'), \
                 ('C:\\p\\.hidden', 1, 1, '2024-01-01T00:00:00Z'), \
                 ('/home/a/b.tar.gz', 1, 1, '2024-01-01T00:00:00Z'); \
             PRAGMA user_version = 4;"
        ))
        .unwrap();
    }
    let cache = tmp.path().join("cache");
    std::fs::create_dir_all(&cache).unwrap();
    std::fs::copy(&path, index_path(&cache)).unwrap();
    // Until a scan migrates it, it reads as empty and nothing is touched.
    assert!(IndexStore::open_read_only(&cache).unwrap().is_none());
    assert!(IndexStore::open_for_write(&cache).unwrap().is_none());

    let store = IndexStore::open(&path).unwrap();
    assert_eq!(store.schema_version().unwrap(), SCHEMA_VERSION);
    // No row was lost or changed, thumbnails and hashes included.
    assert_eq!(store.count().unwrap(), total as u64 + 4);
    let photo = store.get_by_path(r"C:\bulk\Photo42.JPG").unwrap().unwrap();
    assert_eq!(
        (photo.size, photo.thumbnail.as_deref(), photo.dhash),
        (42, Some("t42.jpg"), Some(42))
    );
    assert_eq!(photo.scanned_at, "2024-01-01T00:00:00Z");
    assert_eq!(
        store
            .content_hash_of(r"C:\bulk\Photo42.JPG")
            .unwrap()
            .as_deref(),
        Some("hash42")
    );
    // The new columns are filled for every row, from the first chunk to the last.
    let unfilled: i64 = store
        .conn
        .query_row(
            "SELECT COUNT(*) FROM images WHERE name_key IS NULL",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(unfilled, 0);
    let count = |filter: ImageFilter| {
        store
            .list_matching(SortKey::Path, &filter.check().unwrap(), 0, 100_000)
            .unwrap()
            .len()
    };
    assert_eq!(count(named("photo*")), total as usize);
    assert_eq!(count(named("PHOTO1?.jpg")), 10);
    assert_eq!(count(with_extensions(&["jpg"])), total as usize);
    assert_eq!(count(with_extensions(&["png"])), 1);
    assert_eq!(count(named("\u{e9}t\u{e9}.png")), 1);
    assert_eq!(count(with_extensions(&["gz"])), 1);
    assert_eq!(count(named("*hidden*")), 1);
    // `noext` and `.hidden` have no extension.
    let extensions = store.extension_counts().unwrap();
    assert_eq!(
        extensions
            .iter()
            .map(|entry| entry.extension.as_str())
            .collect::<Vec<_>>(),
        ["gz", "jpg", "png"]
    );
    // It is a current index now: the queries read it, and a replaced row keeps matching.
    store.close().unwrap();
    std::fs::copy(&path, index_path(&cache)).unwrap();
    assert!(IndexStore::open_read_only(&cache).unwrap().is_some());
    let again = IndexStore::open(&path).unwrap();
    let id = again
        .upsert(&image(r"C:\bulk\Photo42.JPG", 99, None))
        .unwrap();
    assert_eq!(id, photo.id);
    let found = again
        .list_matching(
            SortKey::Path,
            &named("photo42.jpg").check().unwrap(),
            0,
            100,
        )
        .unwrap();
    assert_eq!(found.len(), 1);
}

#[test]
fn a_failing_migration_leaves_the_index_at_its_version() {
    let tmp = tempfile::tempdir().unwrap();
    let path = tmp.path().join("index.db");
    {
        let conn = Connection::open(&path).unwrap();
        for migration in &MIGRATIONS[..4] {
            conn.execute_batch(migration).unwrap();
        }
        // A column of version 5 is already there (a half-made index): the migration fails on the
        // second `ALTER TABLE`, after the first one succeeded.
        conn.execute_batch(
            "ALTER TABLE images ADD COLUMN extension TEXT; \
             INSERT INTO images (path, size, mtime_ns, scanned_at) VALUES ('a.jpg', 1, 1, 'x'); \
             PRAGMA user_version = 4;",
        )
        .unwrap();
    }
    assert!(IndexStore::open(&path).is_err());
    let conn = Connection::open(&path).unwrap();
    let version: i64 = conn
        .query_row("PRAGMA user_version", [], |row| row.get(0))
        .unwrap();
    assert_eq!(version, 4);
    // Nothing of the failed attempt is left: the row is still there, the first column is not.
    let columns: Vec<String> = conn
        .prepare("SELECT name FROM pragma_table_info('images')")
        .unwrap()
        .query_map([], |row| row.get(0))
        .unwrap()
        .map(Result::unwrap)
        .collect();
    assert!(!columns.contains(&"name_key".to_string()));
    let rows: i64 = conn
        .query_row("SELECT COUNT(*) FROM images", [], |row| row.get(0))
        .unwrap();
    assert_eq!(rows, 1);
}

#[test]
fn a_replaced_row_keeps_matching_by_its_path() {
    let (library, ids) = library();
    let store = &library.store;
    let mut changed = image(r"C:\p\ete.jpg", 99, Some("2025-05-05T05:05:05"));
    changed.error = Some("decode: x".into());
    assert_eq!(store.upsert(&changed).unwrap(), ids[7]);
    assert_eq!(kept(&library, &ids, &named("ETE.*")), "h");
    assert_eq!(kept(&library, &ids, &with_extensions(&["jpg"])), "abgh");
    assert_eq!(kept(&library, &ids, &sizes(Some(99), Some(99))), "h");
}

/// 200 000 images: `cargo test --release --lib perf_filtered -- --ignored --nocapture`.
#[test]
#[ignore = "slow: indexes 200 000 rows; run with --ignored, preferably --release"]
fn perf_filtered_reads_of_200000_images() {
    use std::time::Instant;
    let tmp = tempfile::tempdir().unwrap();
    let mut store = IndexStore::open_in(&tmp.path().join("cache")).unwrap();
    store
        .transaction(|store| {
            for n in 0..200_000u64 {
                let date =
                    (n % 3 != 0).then(|| format!("20{:02}-{:02}-15T10:00:00", n % 25, n % 12 + 1));
                let extension = ["jpg", "JPG", "png", "jpeg", "webp"][(n % 5) as usize];
                let mut data = image(
                    &format!(r"C:\photos\{}\IMG_{n:06}.{extension}", n % 500),
                    n % 9_000_000,
                    date.as_deref(),
                );
                data.dhash = Some(n);
                store.upsert(&data)?;
            }
            Ok(())
        })
        .unwrap();
    store.exclude_images(&[1, 2, 3]).unwrap();
    let filter = ImageFilter {
        date_taken: DateTaken::Present,
        taken_from: Some("2005-01-01".into()),
        min_size: Some(1000),
        name: Some("img_1*".into()),
        extensions: Some(vec!["jpg".into(), "png".into()]),
        ..ImageFilter::default()
    }
    .check()
    .unwrap();
    for (label, filter) in [("none", CheckedFilter::none()), ("all criteria", filter)] {
        for sort in [SortKey::Path, SortKey::DateTaken, SortKey::Cluster] {
            let started = Instant::now();
            let page = store.list_matching(sort, &filter, 5_000, 100).unwrap();
            let listed = started.elapsed();
            let started = Instant::now();
            let ranged = store.list_sizes_matching(sort, &filter, 0, 50_000).unwrap();
            let ranged_in = started.elapsed();
            let started = Instant::now();
            let position = store
                .position_matching(sort, &filter, page.first().map_or(1, |r| r.id))
                .unwrap();
            let positioned = started.elapsed();
            println!(
                "{label} {sort:?}: page {listed:?} ({}), ids {ranged_in:?} ({}), position {positioned:?} ({position:?})",
                page.len(),
                ranged.len()
            );
        }
        let started = Instant::now();
        let stats = store.stats(&filter).unwrap();
        println!("{label}: stats {:?} ({})", started.elapsed(), stats.total);
        let started = Instant::now();
        let matching = store.matching_ids(&filter).unwrap();
        println!(
            "{label}: matching ids {:?} ({})",
            started.elapsed(),
            matching.len()
        );
    }
    let started = Instant::now();
    let extensions = store.extension_counts().unwrap();
    println!("extensions {:?} ({})", started.elapsed(), extensions.len());
}
