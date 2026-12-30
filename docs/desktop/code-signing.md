# Desktop agent — code signing & notarization

How to sign and notarize **CheckRail Agent** (Tauri 2) builds for macOS and Windows.

Public CI ([`.github/workflows/desktop.yml`](../../.github/workflows/desktop.yml)) produces unsigned `.dmg` and `.msi` builds so pull requests verify cleanly without signing secrets. Self-hosters building their own agent ([self-hosting guide](../self-hosting.md#build-your-own-desktop-agent)) supply their own signing identities via environment variables at build time.

> [!WARNING]
> Unsigned downloads are quarantined by macOS Gatekeeper and flagged by Windows SmartScreen. For local macOS testing of an unsigned build: mount the DMG, drag **CheckRail Agent** to `/Applications`, then run:
>
> ```sh
> xattr -cr "/Applications/CheckRail Agent.app"
> ```

---

## macOS — Apple Developer ID

You need an Apple Developer Program **Developer ID Application** certificate and App Store Connect credentials for notarization.

### Supply the identity via environment variables

`bundle.macOS.signingIdentity` is intentionally not committed in `apps/desktop/src-tauri/tauri.conf.json`, so local and CI builds work without a specific certificate installed. Set `APPLE_SIGNING_IDENTITY` in the build environment instead:

```sh
export APPLE_SIGNING_IDENTITY="Developer ID Application: Your Organization Name (TEAMID)"
```

`hardenedRuntime: true` stays enabled in `tauri.conf.json` — Apple rejects notarization without it.

### Notarization

A signed but un-notarized app still triggers Gatekeeper on download. Tauri notarizes the `.app` automatically during `tauri build` when notarization credentials are present in the environment.

**App Store Connect API key (recommended for CI):**

- `APPLE_API_KEY` — key ID
- `APPLE_API_ISSUER` — issuer UUID
- `APPLE_API_KEY_PATH` — path to the `.p8` key file

**App-specific password (convenient locally):**

- `APPLE_ID`, `APPLE_PASSWORD` (app-specific password), `APPLE_TEAM_ID`

When running in CI, export a `.p12` containing only the *Developer ID Application* identity (not *Developer ID Installer*) and pass:

| Env var / Secret | Value |
| --- | --- |
| `APPLE_CERTIFICATE` | base64-encoded `.p12` containing the Developer ID Application identity |
| `APPLE_CERTIFICATE_PASSWORD` | `.p12` export password |
| `APPLE_SIGNING_IDENTITY` | exact certificate identity string |
| `KEYCHAIN_PASSWORD` | random string used by Tauri for the temporary CI keychain |
| `APPLE_API_KEY`, `APPLE_API_ISSUER`, `APPLE_API_KEY_PATH` | App Store Connect API key credentials |

Never commit certificates, `.p12` bundles, or `.p8` keys.

### Notarize the DMG and verify

Tauri notarizes and staples the `.app` inside the DMG; submit and staple the `.dmg` itself as well, then verify:

```sh
xcrun notarytool submit "CheckRail Agent.dmg" \
  --key "$APPLE_API_KEY_PATH" --key-id "$APPLE_API_KEY" --issuer "$APPLE_API_ISSUER" --wait
xcrun stapler staple "CheckRail Agent.dmg"

codesign -dv --verbose=4 "CheckRail Agent.app"     # identity + hardened runtime
spctl -a -vvv -t install "CheckRail Agent.app"     # Gatekeeper verdict
xcrun stapler validate "CheckRail Agent.app"       # notarization ticket stapled
xcrun stapler validate "CheckRail Agent.dmg"       # DMG ticket stapled
```

---

## Windows — Code signing

An Organization Validation (OV) code-signing certificate or cloud signing service (such as **Azure Artifact Signing** or an OV HSM/cloud signer) is sufficient — Microsoft states that [EV certificates no longer bypass SmartScreen](https://learn.microsoft.com/en-us/windows/apps/package-and-deploy/smartscreen-reputation), and enterprise MDM/Intune deployments verify the publisher signature directly.

### Signing with Azure Artifact Signing in CI

```yaml
- uses: azure/artifact-signing-action@v2
  with:
    endpoint: https://<region>.codesigning.azure.net/
    signing-account-name: <account>
    certificate-profile-name: <profile>
    files-folder: ${{ github.workspace }}\apps\desktop\src-tauri\target\release\bundle
    files-folder-filter: exe,msi
```

Use Windows runners and prefer GitHub OIDC over long-lived client secrets. The endpoint region must match your signing account's region.

### Tauri `signCommand` notes

If you wire signing into `tauri.conf.json` via `bundle.windows.signCommand`:

- Use the **object form** (`{ "cmd": "...", "args": [..., "%1"] }`) rather than a flat string, because the string form can fail to substitute `%1` ([tauri#11754](https://github.com/tauri-apps/tauri/issues/11754)).
- Keep credentials and endpoints in environment variables, not committed in `tauri.conf.json`.
- Pin `SIGNTOOL_PATH` explicitly on newer Windows runners (signtool ≥ 10.0.26100, matching target architecture — [tauri#13991](https://github.com/tauri-apps/tauri/issues/13991)).
- Only sign the application executable and installers (`.exe` / `.msi`), not sidecar binaries.
- Verify every produced artifact after building:

```powershell
signtool verify /pa /v "CheckRail Agent_<version>_x64_en-US.msi"
```

Keep the signing identity stable across releases so publisher reputation carries forward.

---

## Agent updates

The agent shares the server's release number and learns the server's version from each heartbeat. When it is older:

- **A build without an updater key** (the default, and every build from public CI) shows "CheckRail Agent is out of date" and does nothing else. Whoever built it sends out the new one, usually through MDM.
- **A build with an updater key** downloads the new agent and shows "Restart now". It tries at most once an hour, and only while it is older than its server, so publish the agent for a release soon after the server runs it.

| | Installs when the agent stops | Installs on "Restart now" |
|---|---|---|
| macOS, the user can replace the app | Yes | Yes |
| macOS, installed by MDM or another user | No | Yes, macOS asks for an administrator |
| Windows (the `.msi` installs for all users) | No | Yes, Windows asks for an administrator |

If your employees are not administrators, leave the updater off and distribute through MDM.

### Turn it on

1. Generate a key pair once: `npx tauri signer generate -w checkrail-updater.key`. Keep the private key and its password in your secret store. **Agents only accept updates signed with this key: if you lose it, every laptop needs a manual reinstall; if it leaks, someone else can sign updates.** It is separate from the Apple and Windows certificates, which you still need.
2. Put the public half in a config file for release builds, for example `updater.json`. Don't add it to `tauri.conf.json`: a build without the key would then offer updates it should not.

   ```json
   {
     "bundle": { "createUpdaterArtifacts": true },
     "plugins": {
       "updater": {
         "pubkey": "<content of checkrail-updater.key.pub>",
         "endpoints": ["https://<your-download-host>/agent/latest.json"],
         "requireSignedVersion": true
       }
     }
   }
   ```

   `requireSignedVersion` stops a tampered `latest.json` from passing off an old release as a new one. Without it the agent logs an error and leaves updates off.
3. Build with `TAURI_SIGNING_PRIVATE_KEY` and `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` set: `npx tauri build --bundles app,dmg --config updater.json` on macOS, `--bundles msi` on Windows. The build adds `CheckRail Agent.app.tar.gz` and its `.sig` on macOS, and an `.msi.sig` on Windows. If you sign the `.msi` after the build, sign it again for the updater with `npx tauri signer sign --app-version <version>`, because the first `.sig` no longer matches.
4. Upload the files, then `latest.json` last. `signature` is the content of the `.sig` file, not its address:

   ```json
   {
     "version": "0.3.0",
     "platforms": {
       "darwin-aarch64": { "url": "https://<your-download-host>/agent/0.3.0/CheckRail-Agent.app.tar.gz", "signature": "<.sig content>" },
       "windows-x86_64": { "url": "https://<your-download-host>/agent/0.3.0/CheckRail-Agent.msi", "signature": "<.sig content>" }
     }
   }
   ```

An agent built before you turned this on has no updater: install the first build that has it by hand or through MDM.
