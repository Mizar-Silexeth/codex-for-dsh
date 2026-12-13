use crate::error::{HostError, HostResult};
use std::ffi::c_void;
use std::fs;
use std::os::unix::fs::MetadataExt;
use std::os::unix::io::AsRawFd;
use std::os::unix::net::UnixStream;
use std::path::{Path, PathBuf};

unsafe extern "C" {
    fn geteuid() -> u32;
    fn getpid() -> i32;
    fn getppid() -> i32;
}

#[derive(Debug, Clone)]
pub struct PeerCredentials {
    pub pid: u32,
    pub uid: u32,
    pub audit_token: Option<[u32; 8]>,
}

pub fn current_uid() -> u32 {
    unsafe { geteuid() }
}

pub fn current_pid() -> u32 {
    unsafe { getpid() as u32 }
}

pub fn current_parent_pid() -> u32 {
    unsafe { getppid() as u32 }
}

pub fn peer_credentials(stream: &UnixStream) -> HostResult<PeerCredentials> {
    #[cfg(target_os = "macos")]
    {
        use std::os::raw::c_int;
        #[repr(C)]
        struct XuCred {
            cr_version: u32,
            cr_uid: u32,
            cr_ngroups: i16,
            cr_groups: [u32; 16],
        }
        #[repr(C)]
        struct AuditToken {
            val: [u32; 8],
        }
        unsafe extern "C" {
            fn getsockopt(
                socket: c_int,
                level: c_int,
                option_name: c_int,
                option_value: *mut c_void,
                option_len: *mut u32,
            ) -> c_int;
        }
        const SOL_LOCAL: c_int = 0;
        const LOCAL_PEERCRED: c_int = 1;
        const LOCAL_PEERPID: c_int = 2;
        const LOCAL_PEERTOKEN: c_int = 6;
        let fd = stream.as_raw_fd();
        let mut cred = XuCred {
            cr_version: 0,
            cr_uid: 0,
            cr_ngroups: 0,
            cr_groups: [0; 16],
        };
        let mut length = std::mem::size_of::<XuCred>() as u32;
        let result = unsafe {
            getsockopt(
                fd,
                SOL_LOCAL,
                LOCAL_PEERCRED,
                (&mut cred as *mut XuCred).cast(),
                &mut length,
            )
        };
        if result != 0 || length < 12 {
            return Err(HostError::auth("Failed to read Unix peer credentials"));
        }
        let mut pid = 0u32;
        let mut length = std::mem::size_of::<u32>() as u32;
        let result = unsafe {
            getsockopt(
                fd,
                SOL_LOCAL,
                LOCAL_PEERPID,
                (&mut pid as *mut u32).cast(),
                &mut length,
            )
        };
        if result != 0 || length != 4 || pid == 0 {
            return Err(HostError::auth("Failed to read Unix peer PID"));
        }
        let mut token = AuditToken { val: [0; 8] };
        let mut length = std::mem::size_of::<AuditToken>() as u32;
        let result = unsafe {
            getsockopt(
                fd,
                SOL_LOCAL,
                LOCAL_PEERTOKEN,
                (&mut token as *mut AuditToken).cast(),
                &mut length,
            )
        };
        if result != 0 || length != 32 {
            return Err(HostError::auth("Failed to read Unix peer audit token"));
        }
        Ok(PeerCredentials {
            pid,
            uid: cred.cr_uid,
            audit_token: Some(token.val),
        })
    }
    #[cfg(target_os = "linux")]
    {
        use std::os::raw::c_int;
        #[repr(C)]
        struct UCred {
            pid: u32,
            uid: u32,
            gid: u32,
        }
        unsafe extern "C" {
            fn getsockopt(
                socket: c_int,
                level: c_int,
                option_name: c_int,
                option_value: *mut c_void,
                option_len: *mut u32,
            ) -> c_int;
        }
        const SOL_SOCKET: c_int = 1;
        const SO_PEERCRED: c_int = 17;
        let mut cred = UCred {
            pid: 0,
            uid: 0,
            gid: 0,
        };
        let mut length = std::mem::size_of::<UCred>() as u32;
        let result = unsafe {
            getsockopt(
                stream.as_raw_fd(),
                SOL_SOCKET,
                SO_PEERCRED,
                (&mut cred as *mut UCred).cast(),
                &mut length,
            )
        };
        if result != 0 || length != std::mem::size_of::<UCred>() as u32 || cred.pid == 0 {
            return Err(HostError::auth("Failed to read Unix peer credentials"));
        }
        Ok(PeerCredentials {
            pid: cred.pid,
            uid: cred.uid,
            audit_token: None,
        })
    }
    #[cfg(not(any(target_os = "macos", target_os = "linux")))]
    {
        let _ = stream;
        Err(HostError::auth(
            "Unix peer authentication is unsupported on this platform",
        ))
    }
}

pub fn executable_path(pid: u32) -> HostResult<PathBuf> {
    #[cfg(target_os = "macos")]
    {
        use std::os::raw::{c_int, c_uint};
        unsafe extern "C" {
            fn proc_pidpath(pid: c_int, buffer: *mut c_void, buffer_size: c_uint) -> c_int;
        }
        let mut buffer = vec![0u8; 1024];
        let result = unsafe {
            proc_pidpath(
                pid as c_int,
                buffer.as_mut_ptr().cast(),
                buffer.len() as c_uint,
            )
        };
        if result <= 0 {
            return Err(HostError::auth("Failed to resolve peer executable path"));
        }
        let path = String::from_utf8_lossy(&buffer[..result as usize]).into_owned();
        Ok(PathBuf::from(path))
    }
    #[cfg(target_os = "linux")]
    {
        fs::read_link(format!("/proc/{pid}/exe"))
            .map_err(|_| HostError::auth("Failed to resolve peer executable path"))
    }
    #[cfg(not(any(target_os = "macos", target_os = "linux")))]
    {
        let _ = pid;
        Err(HostError::auth(
            "Process identity is unsupported on this platform",
        ))
    }
}

pub fn parent_pid(pid: u32) -> HostResult<u32> {
    #[cfg(target_os = "macos")]
    {
        use std::os::raw::{c_int, c_uint};
        unsafe extern "C" {
            fn proc_pidinfo(
                pid: c_int,
                flavor: c_int,
                arg: u64,
                buffer: *mut c_void,
                buffer_size: c_uint,
            ) -> c_int;
        }
        const PROC_PIDTBSDINFO: c_int = 3;
        // sizeof(struct proc_bsdinfo) on the supported macOS SDKs. The kernel
        // rejects a short buffer, so retain the full ABI-sized slot.
        let mut info = [0u8; 136];
        let result = unsafe {
            proc_pidinfo(
                pid as c_int,
                PROC_PIDTBSDINFO,
                0,
                info.as_mut_ptr().cast(),
                info.len() as c_uint,
            )
        };
        let read_pid =
            |offset: usize| u32::from_le_bytes(info[offset..offset + 4].try_into().unwrap());
        let actual_pid = read_pid(12);
        let actual_ppid = read_pid(16);
        if result <= 0 || actual_pid != pid || actual_ppid == 0 {
            return Err(HostError::auth("Failed to resolve peer parent PID"));
        }
        Ok(actual_ppid)
    }
    #[cfg(target_os = "linux")]
    {
        let stat = fs::read_to_string(format!("/proc/{pid}/stat"))
            .map_err(|_| HostError::auth("Failed to read peer process status"))?;
        let close = stat
            .rfind(')')
            .ok_or_else(|| HostError::auth("Malformed peer process status"))?;
        let fields: Vec<&str> = stat[close + 1..].split_whitespace().collect();
        // Fields after comm: state is index 0, ppid is index 1.
        fields
            .get(1)
            .and_then(|value| value.parse().ok())
            .ok_or_else(|| HostError::auth("Malformed peer parent PID"))
    }
    #[cfg(not(any(target_os = "macos", target_os = "linux")))]
    {
        let _ = pid;
        Err(HostError::auth(
            "Process identity is unsupported on this platform",
        ))
    }
}

pub fn same_file(left: &Path, right: &Path) -> bool {
    match (fs::metadata(left), fs::metadata(right)) {
        (Ok(left), Ok(right)) => left.dev() == right.dev() && left.ino() == right.ino(),
        _ => false,
    }
}

pub fn is_allowed_browser(path: &Path) -> bool {
    let Some(name) = path.file_name().and_then(|value| value.to_str()) else {
        return false;
    };
    let name = name.to_ascii_lowercase();
    [
        "google chrome",
        "google chrome for testing",
        "chrome",
        "chromium",
        "chromium-browser",
        "brave",
        "brave browser",
        "brave-browser",
        "microsoft edge",
        "microsoft-edge",
        "vivaldi",
        "opera",
    ]
    .contains(&name.as_str())
}

pub fn audit_token_hex(token: Option<[u32; 8]>) -> Option<String> {
    token.map(|value| {
        let mut output = String::with_capacity(64);
        for word in value {
            output.push_str(&format!("{word:08x}"));
        }
        output
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn current_process_identity_is_resolvable() {
        assert_eq!(
            executable_path(current_pid()).unwrap(),
            std::env::current_exe().unwrap()
        );
        assert!(parent_pid(current_pid()).unwrap() > 0);
    }
}
