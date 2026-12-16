fn main() {
	// Regenerate the Tauri config files from shared/src/product.json before
	// tauri_build reads them, so branding stays in sync without a manual step
	// (rust-analyzer, plain `cargo build`, etc.). The generated *.json files are
	// gitignored; the committed *.template files are the source. A failure of
	// the generator is not fatal by itself: build.sh / build.bat also run it, and
	// tauri_build surfaces a clear error if a required config is genuinely missing.
	// Info.plist is checked below, since tauri_build does not miss it.
	let manifest_dir = std::env::var("CARGO_MANIFEST_DIR").unwrap();
	println!("cargo:rerun-if-changed=sync-config.ts");
	println!("cargo:rerun-if-changed=tauri.conf.json.template");
	println!("cargo:rerun-if-changed=tauri.linux.conf.json.template");
	println!("cargo:rerun-if-changed=Info.plist.template");
	println!("cargo:rerun-if-changed=../shared/src/product.json");
	match std::process::Command::new("bun")
		.arg("sync-config.ts")
		.current_dir(&manifest_dir)
		.status()
	{
		Ok(status) if status.success() => {}
		Ok(status) => {
			println!("cargo:warning=sync-config.ts exited with {status}; using existing Tauri config files")
		}
		Err(err) => println!(
			"cargo:warning=could not run `bun sync-config.ts` ({err}); using existing Tauri config files"
		),
	}

	// Pass target triple to the code at compile time
	let target = std::env::var("TARGET").unwrap();
	println!("cargo:rustc-env=TARGET_TRIPLE={}", target);

	// The macOS video layer of the player is Objective-C; libmpv itself is loaded at run time.
	if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("macos") {
		println!("cargo:rerun-if-changed=src/player_macos.m");
		cc::Build::new()
			.file("src/player_macos.m")
			.flag("-fobjc-arc")
			.flag("-Wno-deprecated-declarations")
			.compile("player_macos");
		for framework in ["Cocoa", "QuartzCore", "CoreVideo", "OpenGL", "WebKit"] {
			println!("cargo:rustc-link-lib=framework={framework}");
		}
	}
	// Tauri merges Info.plist into the macOS bundle when the file is there and says nothing when
	// it is not, so the app would be built without its usage descriptions. Fail here instead.
	if target.contains("apple-darwin") && !std::path::Path::new(&manifest_dir).join("Info.plist").exists() {
		panic!("app/Info.plist is missing: run `bun sync-config.ts` in the app directory");
	}
	tauri_build::build()
}
