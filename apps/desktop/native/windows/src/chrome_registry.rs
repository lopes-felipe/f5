use base64::{engine::general_purpose::STANDARD, Engine};
use serde_json::{json, Value};
use windows::{
    core::PCWSTR,
    Win32::{
        Foundation::{ERROR_FILE_NOT_FOUND, ERROR_MORE_DATA, ERROR_PATH_NOT_FOUND, ERROR_SUCCESS},
        System::{
            Environment::ExpandEnvironmentStringsW,
            Registry::{
                RegCloseKey, RegOpenKeyExW, RegQueryValueExW, HKEY, HKEY_CURRENT_USER,
                HKEY_LOCAL_MACHINE, KEY_QUERY_VALUE, KEY_WOW64_32KEY, KEY_WOW64_64KEY,
                REG_EXPAND_SZ, REG_SAM_FLAGS, REG_SZ, REG_VALUE_TYPE,
            },
        },
    },
};

const CHROME_KEY: &str = r"Software\Google\Chrome\NativeMessagingHosts";
const MAX_VALUE_BYTES: usize = 32 * 1024;
const SLOTS: [(&str, HKEY, &str, REG_SAM_FLAGS); 4] = [
    ("HKCU", HKEY_CURRENT_USER, "32", KEY_WOW64_32KEY),
    ("HKCU", HKEY_CURRENT_USER, "64", KEY_WOW64_64KEY),
    ("HKLM", HKEY_LOCAL_MACHINE, "32", KEY_WOW64_32KEY),
    ("HKLM", HKEY_LOCAL_MACHINE, "64", KEY_WOW64_64KEY),
];

struct Key(HKEY);

impl Drop for Key {
    fn drop(&mut self) {
        let _ = unsafe { RegCloseKey(self.0) };
    }
}

fn wide(input: &str) -> Vec<u16> {
    input.encode_utf16().chain([0]).collect()
}

/// Query only the unnamed value through the requested view. Use one bounded call
/// so a concurrent write cannot mix the type from one read with data from another.
fn read_default(hive: HKEY, subkey: &str, view: REG_SAM_FLAGS) -> Value {
    let subkey = wide(subkey);
    let mut key = HKEY::default();
    let status = unsafe {
        RegOpenKeyExW(
            hive,
            PCWSTR(subkey.as_ptr()),
            None,
            KEY_QUERY_VALUE | view,
            &mut key,
        )
    };
    match status {
        ERROR_FILE_NOT_FOUND | ERROR_PATH_NOT_FOUND => return json!({ "state": "key-absent" }),
        ERROR_SUCCESS => {}
        _ => return json!({ "state": "error", "operation": "open", "code": status.0 }),
    }

    let key = Key(key);
    let mut value_type = REG_VALUE_TYPE::default();
    let mut bytes = vec![0u8; MAX_VALUE_BYTES];
    let mut size = bytes.len() as u32;
    let status = unsafe {
        RegQueryValueExW(
            key.0,
            PCWSTR::null(),
            None,
            Some(&mut value_type),
            Some(bytes.as_mut_ptr()),
            Some(&mut size),
        )
    };
    match status {
        ERROR_FILE_NOT_FOUND => return json!({ "state": "default-absent" }),
        ERROR_MORE_DATA => return json!({ "state": "too-large" }),
        ERROR_SUCCESS => bytes.truncate(size as usize),
        _ => return json!({ "state": "error", "operation": "query", "code": status.0 }),
    }
    decode_value(value_type, &bytes)
}

fn reg_string(bytes: &[u8]) -> Option<String> {
    if bytes.len() % 2 != 0 {
        return None;
    }
    let units: Vec<_> = bytes
        .chunks_exact(2)
        .map(|pair| u16::from_le_bytes([pair[0], pair[1]]))
        .collect();
    let content = units.strip_suffix(&[0]).unwrap_or(&units);
    if content.is_empty() || content.contains(&0) {
        return None;
    }
    String::from_utf16(content).ok()
}

fn expand(text: &str) -> Result<String, &'static str> {
    let input = wide(text);
    let mut output = vec![0u16; MAX_VALUE_BYTES / 2];
    let count = unsafe { ExpandEnvironmentStringsW(PCWSTR(input.as_ptr()), Some(&mut output)) };
    if count == 0 {
        return Err("expand-failed");
    }
    if count as usize > output.len() {
        return Err("expanded-too-large");
    }
    if count == 1 {
        return Err("invalid-string");
    }
    String::from_utf16(&output[..count as usize - 1]).map_err(|_| "invalid-utf16")
}

fn decode_value(value_type: REG_VALUE_TYPE, data: &[u8]) -> Value {
    let raw_base64 = STANDARD.encode(data);
    let error = |reason: &str| {
        json!({
            "state": "invalid-value", "reason": reason,
            "valueType": value_type.0, "rawBase64": raw_base64,
        })
    };
    if value_type != REG_SZ && value_type != REG_EXPAND_SZ {
        return error("unsupported-type");
    }
    let Some(text) = reg_string(data) else {
        return error("invalid-string");
    };
    let path = if value_type == REG_EXPAND_SZ {
        match expand(&text) {
            Ok(path) => path,
            Err(reason) => return error(reason),
        }
    } else {
        text
    };
    json!({
        "state": "value", "valueType": value_type.0, "rawBase64": raw_base64, "path": path,
    })
}

/// Developer probe for Chrome Stable. Reports all slots, independent of Chrome policy.
/// The CLI cannot name a different registry root, write values, or launch the manifest.
pub(crate) fn inspect(host: &str) -> Option<Value> {
    if host.len() > 255
        || !host.split('.').all(|component| {
            !component.is_empty()
                && component
                    .bytes()
                    .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'_')
        })
    {
        return None;
    }
    let subkey = format!("{CHROME_KEY}\\{host}");
    let slots: Vec<_> = SLOTS
        .iter()
        .map(|&(root, hive, view, flags)| {
            json!({
                "key": format!("{root}\\{subkey}"), "view": view,
                "result": read_default(hive, &subkey, flags),
            })
        })
        .collect();
    Some(json!({ "host": host, "slots": slots }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use windows::Win32::System::Registry::{
        RegCreateKeyExW, RegDeleteKeyExW, RegSetValueExW, KEY_SET_VALUE, REG_BINARY,
        REG_OPTION_VOLATILE,
    };

    struct Fixture(String);

    impl Drop for Fixture {
        fn drop(&mut self) {
            let subkey = wide(&self.0);
            let _ = unsafe {
                RegDeleteKeyExW(
                    HKEY_CURRENT_USER,
                    PCWSTR(subkey.as_ptr()),
                    KEY_WOW64_64KEY.0,
                    None,
                )
            };
        }
    }

    fn utf16_bytes(value: &str) -> Vec<u8> {
        wide(value).into_iter().flat_map(u16::to_le_bytes).collect()
    }

    #[test]
    fn reads_both_user_views_and_preserves_exact_default_value_bytes() {
        let fixture = Fixture(format!(
            r"Software\F5ChromeRegistryTest-{}",
            uuid::Uuid::new_v4()
        ));
        let read = |view| read_default(HKEY_CURRENT_USER, &fixture.0, view);
        assert_eq!(read(KEY_WOW64_64KEY)["state"], "key-absent");
        let path = wide(&fixture.0);
        let mut key = HKEY::default();
        assert_eq!(
            unsafe {
                RegCreateKeyExW(
                    HKEY_CURRENT_USER,
                    PCWSTR(path.as_ptr()),
                    None,
                    PCWSTR::null(),
                    REG_OPTION_VOLATILE,
                    KEY_SET_VALUE | KEY_WOW64_64KEY,
                    None,
                    &mut key,
                    None,
                )
            },
            ERROR_SUCCESS,
        );
        let key = Key(key);
        assert_eq!(read(KEY_WOW64_64KEY)["state"], "default-absent");

        let manifest = r"%SystemRoot%\F5\ação-测试.json";
        let data = utf16_bytes(manifest);
        assert_eq!(
            unsafe { RegSetValueExW(key.0, PCWSTR::null(), None, REG_EXPAND_SZ, Some(&data)) },
            ERROR_SUCCESS,
        );
        let expected = format!(
            r"{}\F5\ação-测试.json",
            std::env::var("SystemRoot").expect("Windows system directory"),
        );
        for view in [KEY_WOW64_32KEY, KEY_WOW64_64KEY] {
            assert_eq!(
                read(view),
                json!({
                    "state": "value", "valueType": REG_EXPAND_SZ.0,
                    "rawBase64": STANDARD.encode(&data), "path": expected,
                })
            );
        }
        let oversized = vec![1u8; MAX_VALUE_BYTES + 1];
        assert_eq!(
            unsafe { RegSetValueExW(key.0, PCWSTR::null(), None, REG_BINARY, Some(&oversized)) },
            ERROR_SUCCESS,
        );
        assert_eq!(read(KEY_WOW64_32KEY)["state"], "too-large");
    }

    #[test]
    fn keeps_unsupported_or_malformed_value_bytes() {
        for (value_type, data, reason) in [
            (REG_BINARY, &[1, 2, 255][..], "unsupported-type"),
            (REG_SZ, &[70][..], "invalid-string"),
            (REG_SZ, &[0, 0xd8, 0, 0][..], "invalid-string"),
            (REG_SZ, &[70, 0, 0, 0, 71, 0][..], "invalid-string"),
        ] {
            assert_eq!(
                decode_value(value_type, data),
                json!({
                    "state": "invalid-value", "reason": reason,
                    "valueType": value_type.0, "rawBase64": STANDARD.encode(data),
                })
            );
        }
        // Windows does not guarantee terminating nulls for string values.
        assert_eq!(decode_value(REG_SZ, &[70, 0])["path"], "F");
    }

    #[test]
    fn refuses_other_roots_and_reports_chrome_lookup_order() {
        for input in ["", ".host", "host.", "a..b", r"host\secret", "host/secret"] {
            assert!(inspect(input).is_none());
        }
        let report = inspect(&format!("f5_probe_{}", uuid::Uuid::new_v4().simple())).unwrap();
        let slots = report["slots"].as_array().unwrap();
        assert_eq!(slots.len(), SLOTS.len());
        for (slot, (root, _, view, _)) in slots.iter().zip(SLOTS) {
            assert_eq!(slot["view"], view);
            assert!(slot["key"].as_str().unwrap().starts_with(root));
            assert_eq!(slot["result"]["state"], "key-absent");
        }
    }
}
