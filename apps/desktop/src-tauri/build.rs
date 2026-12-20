fn main() {
    if std::env::var("PROFILE").as_deref() != Ok("release") {
        let target = std::env::var("TARGET").expect("Cargo TARGET is set");
        let root = std::path::PathBuf::from(
            std::env::var("CARGO_MANIFEST_DIR").expect("Cargo manifest directory is set"),
        );
        let suffix = if target.contains("windows") {
            ".exe"
        } else {
            ""
        };
        let sidecar = root
            .join("binaries")
            .join(format!("mcp-node-{target}{suffix}"));
        if !sidecar.exists() {
            std::fs::create_dir_all(sidecar.parent().unwrap()).expect("create sidecar directory");
            std::fs::write(&sidecar, []).expect("create debug sidecar placeholder");
        }
        for resource in [
            "resources/desktop-engine.mjs",
            "resources/third-party/CHECKRAIL-LICENSE",
            "resources/third-party/node/LICENSE",
            "resources/third-party/node/NOTICE",
            "resources/third-party/THIRD_PARTY_NOTICES.txt",
        ] {
            let path = root.join(resource);
            if !path.exists() {
                std::fs::create_dir_all(path.parent().unwrap()).expect("create resource directory");
                std::fs::write(path, "").expect("create debug resource placeholder");
            }
        }
    }
    tauri_build::build()
}
