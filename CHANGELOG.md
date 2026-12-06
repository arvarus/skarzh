# Changelog

## [0.2.0](https://github.com/arvarus/skarzh/compare/v0.1.0...v0.2.0) (2026-12-06)


### Features

* **backend:** scan folders, read EXIF, generate thumbnails and perceptual hashes ([#5](https://github.com/arvarus/skarzh/issues/5)) ([42f9fce](https://github.com/arvarus/skarzh/commit/42f9fceb7ee59184aff3c4387e89479660b646ca))
* **library:** add a filter bar to the library screen ([#28](https://github.com/arvarus/skarzh/issues/28)) ([71c33c6](https://github.com/arvarus/skarzh/commit/71c33c6afce41525d841c6a3f4b40f65ba596d05))
* **library:** add a side panel with a large preview and the image details ([#14](https://github.com/arvarus/skarzh/issues/14)) ([5f71a4e](https://github.com/arvarus/skarzh/commit/5f71a4e3eea99f3840d8ca96ed509067d737cbf1))
* **library:** add a single-image view with a filmstrip ([#26](https://github.com/arvarus/skarzh/issues/26)) ([5c09aee](https://github.com/arvarus/skarzh/commit/5c09aeec8da43c9c15e9fb8264eddc68ad33c915))
* **library:** copy or move images to the destination folder (backend) ([#29](https://github.com/arvarus/skarzh/issues/29)) ([e17b06e](https://github.com/arvarus/skarzh/commit/e17b06e9ccca4789bf3ef9dda992bb5afdcc4a18))
* **library:** filter the images by date taken, size, name and extension (backend) ([#27](https://github.com/arvarus/skarzh/issues/27)) ([b74b9e6](https://github.com/arvarus/skarzh/commit/b74b9e6539d7a852e95c8ff0289e27073187ecdb))
* **library:** flag byte-identical images in the side panel ([#25](https://github.com/arvarus/skarzh/issues/25)) ([3cfef3a](https://github.com/arvarus/skarzh/commit/3cfef3aa02e62204cfaa1ebf00782df44a4d30da))
* **library:** group images into clusters ([#20](https://github.com/arvarus/skarzh/issues/20)) ([bbfa03a](https://github.com/arvarus/skarzh/commit/bbfa03a5374100be51f249400ad401fe8f1b8cd5))
* **library:** move images to the Recycle Bin ([#22](https://github.com/arvarus/skarzh/issues/22)) ([e1572eb](https://github.com/arvarus/skarzh/commit/e1572ebb28b3ede7c3250fda3a492dfd91c88e7f))
* **library:** move the image to the Recycle Bin from the full screen view ([#24](https://github.com/arvarus/skarzh/issues/24)) ([53e319b](https://github.com/arvarus/skarzh/commit/53e319b73c8637ca4d758a379e5b3d58395036c2))
* **library:** open an image full screen from the grid ([#15](https://github.com/arvarus/skarzh/issues/15)) ([3e60661](https://github.com/arvarus/skarzh/commit/3e606612684c4cc84ace4d7c2a7f0984d98790b3))
* **library:** remove images from the session ([#21](https://github.com/arvarus/skarzh/issues/21)) ([64e8138](https://github.com/arvarus/skarzh/commit/64e813855e77c18688d1fbfe1749f241424c4443))
* **library:** select several images in the grid ([#19](https://github.com/arvarus/skarzh/issues/19)) ([c4fed50](https://github.com/arvarus/skarzh/commit/c4fed503a4c91c8a47d9b3d44d1301c0729aabd7))
* **library:** send the selected images to the destination (front end) ([#30](https://github.com/arvarus/skarzh/issues/30)) ([6837815](https://github.com/arvarus/skarzh/commit/68378150dd47433b4bf796ac241a1df1a7fb0cc5))
* **library:** sort by similarity to group near-duplicate images ([#16](https://github.com/arvarus/skarzh/issues/16)) ([862f34b](https://github.com/arvarus/skarzh/commit/862f34bd0b5e181f2a880e7df9d21004e877aa74))
* **session:** add the path template to the summary and context to errors ([#12](https://github.com/arvarus/skarzh/issues/12)) ([fe0d886](https://github.com/arvarus/skarzh/commit/fe0d88617d87319225c64b35033992d3c2ed3da6))
* **session:** persist the session, resume it or reset it ([#3](https://github.com/arvarus/skarzh/issues/3)) ([f4224c2](https://github.com/arvarus/skarzh/commit/f4224c20119befe705a0c3b0197579c05fe4be9d))
* **ui:** first-run setup wizard and continue / new session screen ([#4](https://github.com/arvarus/skarzh/issues/4)) ([c1128c5](https://github.com/arvarus/skarzh/commit/c1128c573e21cb552e708bd6e0ab74d2e9761bd9))
* **ui:** virtualised thumbnail grid ([#6](https://github.com/arvarus/skarzh/issues/6)) ([bbcc6ee](https://github.com/arvarus/skarzh/commit/bbcc6ee16a254fc213320c8d8c84dfe16055ca06))


### Bug Fixes

* **ci:** keep Prettier off the files release-please rewrites ([#10](https://github.com/arvarus/skarzh/issues/10)) ([16a2997](https://github.com/arvarus/skarzh/commit/16a2997d42a85c11a66fc8f18c222fc8c926772f))
* **library:** do not let a session reset wait behind a preview stuck on slow I/O ([#17](https://github.com/arvarus/skarzh/issues/17)) ([c184360](https://github.com/arvarus/skarzh/commit/c18436001437a77e18cd62ad6bdc9f5f3721bddb))
* **library:** keep the grid anchored when the side panel opens or closes ([#23](https://github.com/arvarus/skarzh/issues/23)) ([596573b](https://github.com/arvarus/skarzh/commit/596573b431607040bb05cadae166c4c7799f59b0))
* **library:** keep the grid scroll position when the first click gives it the focus ([#31](https://github.com/arvarus/skarzh/issues/31)) ([402e8b5](https://github.com/arvarus/skarzh/commit/402e8b5169abaf2f333c9bab98ab9008ca971517))
* **library:** keep the side-panel selection on the same image when the order changes ([#18](https://github.com/arvarus/skarzh/issues/18)) ([c49b761](https://github.com/arvarus/skarzh/commit/c49b761ae91e6244fd0200d561c6319b22368795))


### Performance Improvements

* **library:** cap decoding memory for large images ([#8](https://github.com/arvarus/skarzh/issues/8)) ([8230351](https://github.com/arvarus/skarzh/commit/8230351945431c34388215fdc60e8f6366c2abbc))
