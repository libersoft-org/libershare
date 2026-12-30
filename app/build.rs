fn main() {
	// Never reuse a config containing the version or public key of a previous build.
	let manifest_dir = std::env::var("CARGO_MANIFEST_DIR").unwrap();
	println!("cargo:rerun-if-changed=sync-config.ts");
	println!("cargo:rerun-if-changed=tauri.conf.json.template");
	println!("cargo:rerun-if-changed=tauri.linux.conf.json.template");
	println!("cargo:rerun-if-changed=Info.plist.template");
	println!("cargo:rerun-if-changed=../shared/src/product.json");
	println!("cargo:rerun-if-env-changed=LISH_UPDATE_MODE");
	let product: serde_json::Value = serde_json::from_slice(
		&std::fs::read("../shared/src/product.json").expect("Missing product.json"),
	).expect("Invalid product.json");
	assert_eq!(product["version"], env!("CARGO_PKG_VERSION"), "Cargo and product versions must match");
	let name = product["name"].as_str().expect("Missing product name");
	println!("cargo:rustc-env=LISH_PRODUCT_NAME={name}");
	let default = if product["release"].is_object() { "notify" } else { "off" };
	let mode = std::env::var("LISH_UPDATE_MODE").ok().filter(|v| !v.is_empty()).unwrap_or_else(|| default.into());
	assert!(matches!(mode.as_str(), "off" | "notify" | "test" | "release"), "Invalid LISH_UPDATE_MODE");
	if matches!(mode.as_str(), "release" | "test") {
		println!("cargo:rerun-if-changed=updater.pub");
	}
	if mode == "test" {
		println!("cargo:rerun-if-changed=updater-test-url.txt");
	}
	let generate = |bin| std::process::Command::new(bin)
		.arg("sync-config.ts")
		.env("LISH_UPDATE_MODE", &mode)
		.current_dir(&manifest_dir)
		.status();
	let status = generate("bun").or_else(|e| {
		if cfg!(windows) && e.kind() == std::io::ErrorKind::NotFound { generate("bun.cmd") } else { Err(e) }
	}).expect("Unable to run bun sync-config.ts");
	assert!(status.success(), "Failed to generate Tauri config");
	println!("cargo:rustc-env=LISH_UPDATE_MODE={mode}");

	// Pass target triple to the code at compile time
	let target = std::env::var("TARGET").unwrap();
	println!("cargo:rustc-env=TARGET_TRIPLE={}", target);
	// Tauri merges Info.plist into the macOS bundle when the file is there and says nothing when
	// it is not, so the app would be built without its usage descriptions. Fail here instead.
	if target.contains("apple-darwin") && !std::path::Path::new(&manifest_dir).join("Info.plist").exists() {
		panic!("app/Info.plist is missing: run `bun sync-config.ts` in the app directory");
	}
	tauri_build::build();
	// Cargo embeds Tauri's Common Controls v6 manifest only into binary targets.
	if target.ends_with("windows-msvc") {
		println!("cargo:rustc-link-search=native={}", std::env::var("OUT_DIR").unwrap());
	}
}
