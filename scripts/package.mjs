#!/usr/bin/env node
// Builds the desktop app's installers into dist/installers/ (REQ-025-jqf, REQ-026-5j2).
//
//   npm run package                 every installer this machine can build
//   npm run package -- arch deb     only some (Linux: arch, appimage, deb, rpm)
//
// Linux builds the Arch package, AppImage, .deb and .rpm. Windows builds the setup .exe.
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const desktop = join(root, "apps", "desktop");
const tauriDir = join(desktop, "src-tauri");
const { version } = JSON.parse(readFileSync(join(tauriDir, "tauri.conf.json"), "utf8"));
const out = join(root, "dist", "installers");
const bundleDir = join(tauriDir, "target", "release", "bundle");
const windows = process.platform === "win32";

function run(cmd, args, cwd, env = {}) {
  const r = spawnSync(cmd, args, { cwd, stdio: "inherit", shell: windows, env: { ...process.env, ...env } });
  if (r.status !== 0) throw new Error(`${cmd} ${args.join(" ")} failed`);
}

/** The one file in a bundle folder with this extension, copied to dist/installers under `name`. */
function collect(folder, ext, name) {
  const dir = join(bundleDir, folder);
  const file = existsSync(dir) && readdirSync(dir).find((f) => f.endsWith(ext) && f.includes(version));
  if (!file) throw new Error(`No ${ext} built in ${dir}`);
  copyFileSync(join(dir, file), join(out, name ?? file));
  console.log(`  dist/installers/${name ?? file}`);
}

/** Arch package around the release binary (no compiling in makepkg). */
function archPackage() {
  const which = spawnSync("sh", ["-c", "command -v makepkg"]);
  if (which.status !== 0) throw new Error("makepkg not found: the Arch package is built on Arch Linux.");
  const work = mkdtempSync(join(tmpdir(), "charter-pkg-"));
  try {
    copyFileSync(join(tauriDir, "target", "release", "charter"), join(work, "charter"));
    for (const size of ["32x32", "128x128"]) copyFileSync(join(tauriDir, "icons", `${size}.png`), join(work, `${size}.png`));
    copyFileSync(join(tauriDir, "icons", "128x128@2x.png"), join(work, "256x256.png"));
    writeFileSync(
      join(work, "charter.desktop"),
      [
        "[Desktop Entry]",
        "Type=Application",
        "Name=Charter",
        "Comment=PRD/BRD scope gate for AI-built software",
        "Exec=charter",
        "Icon=charter",
        "Terminal=false",
        "Categories=Development;",
        "StartupWMClass=charter",
        "",
      ].join("\n"),
    );
    writeFileSync(
      join(work, "PKGBUILD"),
      `pkgname=charter
pkgver=${version}
pkgrel=1
pkgdesc="PRD/BRD scope gate for AI-built software (desktop app)"
arch=('x86_64')
license=('GPL-3.0-only')
depends=('webkit2gtk-4.1' 'gtk3')
options=('!strip' '!debug')
source=()

package() {
  install -Dm755 "$startdir/charter" "$pkgdir/usr/bin/charter"
  install -Dm644 "$startdir/charter.desktop" "$pkgdir/usr/share/applications/charter.desktop"
  for size in 32x32 128x128 256x256; do
    install -Dm644 "$startdir/$size.png" "$pkgdir/usr/share/icons/hicolor/$size/apps/charter.png"
  done
}
`,
    );
    run("makepkg", ["-f", "--nodeps", "--noconfirm"], work, { PKGDEST: work, PKGEXT: ".pkg.tar.zst" });
    const built = readdirSync(work).find((f) => f.endsWith(".pkg.tar.zst"));
    if (!built) throw new Error("makepkg produced no package");
    const name = `charter-${version}-x86_64.pkg.tar.zst`;
    copyFileSync(join(work, built), join(out, name));
    console.log(`  dist/installers/${name}`);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

mkdirSync(out, { recursive: true });
const tauri = ["tauri", "build"];

if (windows) {
  run("npx", [...tauri, "--bundles", "nsis"], desktop);
  console.log("Installers:");
  collect("nsis", "-setup.exe", `Charter-${version}-setup.exe`);
} else if (process.platform === "linux") {
  const all = ["arch", "appimage", "deb", "rpm"];
  const wanted = process.argv.slice(2).length ? process.argv.slice(2) : all;
  const unknown = wanted.filter((w) => !all.includes(w));
  if (unknown.length) throw new Error(`Unknown installer(s): ${unknown.join(", ")}. Choose from ${all.join(", ")}.`);
  const bundles = wanted.filter((w) => w !== "arch");
  // AppImage tooling runs without FUSE (containers, CI).
  run("npx", bundles.length ? [...tauri, "--bundles", bundles.join(",")] : [...tauri, "--no-bundle"], desktop, {
    APPIMAGE_EXTRACT_AND_RUN: "1",
  });
  console.log("Installers:");
  if (wanted.includes("arch")) archPackage();
  if (wanted.includes("appimage")) collect("appimage", ".AppImage", `Charter-${version}.AppImage`);
  if (wanted.includes("deb")) collect("deb", ".deb");
  if (wanted.includes("rpm")) collect("rpm", ".rpm");
} else {
  throw new Error("Charter's installers are built on Linux or Windows.");
}
