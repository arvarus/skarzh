//! The physical memory of the machine, used to size the decode memory budget.

/// Total physical memory in bytes, or `None` when it cannot be determined.
pub fn total_physical_bytes() -> Option<u64> {
    #[cfg(windows)]
    {
        windows_total_physical_bytes()
    }
    #[cfg(not(windows))]
    {
        None
    }
}

/// One of the two `unsafe` spots of the library (the other is [`file_id`](super::file_id)): one
/// call to `GlobalMemoryStatusEx`.
#[cfg(windows)]
fn windows_total_physical_bytes() -> Option<u64> {
    use windows_sys::Win32::System::SystemInformation::{GlobalMemoryStatusEx, MEMORYSTATUSEX};

    // SAFETY: `status` is a plain C struct that is valid when zeroed, with `dwLength` set to its
    // size as the API requires; the pointer is valid and exclusive for the duration of the call,
    // and the function only writes into the struct.
    let total = unsafe {
        let mut status: MEMORYSTATUSEX = std::mem::zeroed();
        status.dwLength = std::mem::size_of::<MEMORYSTATUSEX>() as u32;
        if GlobalMemoryStatusEx(&mut status) == 0 {
            return None;
        }
        status.ullTotalPhys
    };
    (total > 0).then_some(total)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    #[cfg(windows)]
    fn reports_a_plausible_amount_of_memory() {
        let total = total_physical_bytes().expect("the memory status is available on Windows");
        // Any machine that runs the application has more than 512 MiB, and none has 64 TiB.
        assert!(total > 512 << 20, "{total} bytes");
        assert!(total < 64 << 40, "{total} bytes");
    }
}
