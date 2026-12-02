import { spawn, execFileSync } from "node:child_process";
import path from "node:path";
import fs from "node:fs";
import { Marionette, sleep } from "./marionette.mjs";
// End-to-end test: loads the extension into a throwaway headless Firefox profile via Marionette,
// serves a mock of the TTD pilgrim-details page at the real hostname (plain HTTP through a local
// proxy, so the production host check and content-script matches are exercised unchanged),
// then fills it from the on-page button and from the popup's message path.
//   FIREFOX_BIN=/path/to/firefox node e2e/run.mjs
const E2E = new URL(".", import.meta.url).pathname;
const S = E2E + "work/";
const FIREFOX = process.env.FIREFOX_BIN || "/Applications/Firefox.app/Contents/MacOS/firefox";
// HEADED=1 shows the Firefox window and slows each step down; KEEP_OPEN=1 leaves Firefox and the
// mock server running after the test so the extension can be tried by hand in that window.
const HEADED = !!process.env.HEADED, KEEP_OPEN = !!process.env.KEEP_OPEN;
const profile = S + "profile";
fs.rmSync(S, { recursive: true, force: true });
fs.mkdirSync(S + "out", { recursive: true });
// Test copy of the extension with an http:// match for the proxied hostname.
execFileSync("rsync", ["-a", "--exclude", "e2e", "--exclude", "dist", "--exclude", "node_modules", "--exclude", ".git", path.resolve(E2E, "..") + "/", S + "ext/"]);
const manifest = JSON.parse(fs.readFileSync(S + "ext/manifest.json", "utf8"));
manifest.host_permissions.push("http://ttdevasthanams.ap.gov.in/*");
manifest.content_scripts[0].matches.push("http://ttdevasthanams.ap.gov.in/*");
fs.writeFileSync(S + "ext/manifest.json", JSON.stringify(manifest, null, 2));
// Mock page + React UMD (downloaded once).
fs.cpSync(E2E + "mock", S + "mock", { recursive: true });
for (const [file, url] of [["react.js", "https://unpkg.com/react@18.3.1/umd/react.production.min.js"], ["react-dom.js", "https://unpkg.com/react-dom@18.3.1/umd/react-dom.production.min.js"]]) {
  const cached = E2E + "mock/" + file;
  if (!fs.existsSync(cached)) execFileSync("curl", ["-sfL", "-o", cached, url]);
  fs.copyFileSync(cached, S + "mock/" + file);
}
const server = spawn("python3", [E2E + "serve.py", S + "mock"], { stdio: "ignore", detached: KEEP_OPEN });
fs.mkdirSync(profile, { recursive: true });
fs.writeFileSync(profile + "/user.js", `
user_pref("marionette.port", 2828);
user_pref("browser.shell.checkDefaultBrowser", false);
user_pref("datareporting.policy.dataSubmissionPolicyBypassNotification", true);
user_pref("browser.startup.homepage_override.mstone", "ignore");
user_pref("browser.aboutwelcome.enabled", false);
user_pref("extensions.webextensions.remote", true);
user_pref("xpinstall.signatures.required", false);
user_pref("extensions.webextOptionalPermissionPrompts", false);
user_pref("network.proxy.type", 1);
user_pref("network.proxy.http", "127.0.0.1");
user_pref("network.proxy.http_port", 8765);
user_pref("network.proxy.no_proxies_on", "");
user_pref("network.proxy.allow_hijacking_localhost", true);
user_pref("dom.security.https_first", false);
user_pref("dom.security.https_only_mode", false);
user_pref("browser.urlbar.suggest.quicksuggest.sponsored", false);
`);
const ff = spawn(FIREFOX, ["-marionette", ...(HEADED ? [] : ["-headless"]), "-no-remote", "-profile", profile],
  { stdio: "ignore", detached: KEEP_OPEN, env: { ...process.env, MOZ_REMOTE_ALLOW_SYSTEM_ACCESS: "1" } });
const m = new Marionette();
m.stepDelay = HEADED ? 1500 : 0;
const out = {};
try {
  await m.connect();
  const session = await m.newSession();
  out.firefox = session.capabilities.browserVersion;
  // Fail fast instead of hanging for Marionette's default five-minute page-load wait.
  await m.send("WebDriver:SetTimeouts", { pageLoad: 20000, script: 20000, implicit: 0 });
  // Install the test build and discover its internal UUID (needed for the moz-extension:// popup URL).
  const addon = await m.installAddon(S + "ext");
  out.pass = false;
  out.addonId = addon.value;
  await m.setContext("chrome");
  const uuids = JSON.parse(await m.exec(`return Services.prefs.getStringPref("extensions.webextensions.uuids");`));
  await m.setContext("content");
  const uuid = uuids[out.addonId];
  const popupUrl = `moz-extension://${uuid}/popup/index.html`;

  // Seed storage via the popup page's extension context; also exercise the popup UI (add one pilgrim through the form).
  await m.navigate(popupUrl);
  await sleep(500);
  out.bannerShownBefore = await m.exec(`return !document.getElementById('perm-banner').hidden`);
  if (out.bannerShownBefore) { await m.click(await m.find("#grant-access")); await sleep(1000);
    out.bannerShownAfter = await m.exec(`return !document.getElementById('perm-banner').hidden`); }
  await m.execAsync(`const done = arguments[0]; browser.storage.local.set({
    pilgrims: [{ id: "p1", name: "Rama Krishna", age: "34", gender: "Male", idType: "Aadhaar Card", idNumber: "999912345676", selected: true }],
    contact: { email: "rama@example.in", city: "Tirupati", state: "Andhra Pradesh", country: "India", pincode: "517501" } }).then(() => done(true));`);
  await m.navigate(popupUrl); await sleep(400);
  await m.click(await m.find("#add-pilgrim"));
  for (const [k, v] of [["name", "Sita Devi"], ["age", "31"], ["idNumber", "999912345684"]]) {
    const id = await m.find(`#pilgrim-form [name="${k}"]`);
    await m.send("WebDriver:ElementSendKeys", { id, text: v });
  }
  await m.exec(`const f = document.querySelector('#pilgrim-form'); f.elements.gender.value = "Female"; f.elements.idType.value = "Aadhaar Card";`);
  await m.click(await m.find('#pilgrim-form button[type="submit"]'));
  await sleep(400);
  out.popupFormErrors = await m.exec(`return document.querySelector('#form-errors').textContent`);
  out.popupListNames = await m.exec(`return [...document.querySelectorAll('#pilgrim-list .who')].map(e => e.textContent)`);
  await m.screenshot(S + "out/popup.png");

  // Open the mock booking page and press the on-page button (a trusted click, as the handler requires).
  await m.navigate("http://ttdevasthanams.ap.gov.in/pilgrim-details");
  await sleep(800);
  out.pageUrl = (await m.send("WebDriver:GetCurrentURL")).value;
  out.pageTitle = await m.exec(`return document.title + " | rows=" + document.querySelectorAll('input[name=fname]').length + " | readyState=" + document.readyState + " | React=" + typeof React + "/" + typeof ReactDOM + " | errors=" + JSON.stringify(window.__errors) + " | scripts=" + [...document.scripts].map(s => s.src).join(",")`);
  out.fabPresent = !!(await m.exec(`return document.getElementById('ttdqf-fab')`));
  if (!out.fabPresent) {
    await sleep(1500);
    out.fabPresent = !!(await m.exec(`return document.getElementById('ttdqf-fab')`));
    const h = (await m.send("WebDriver:GetWindowHandle")).value;
    await m.newTab(); await m.navigate(popupUrl); await sleep(300);
    out.perms = await m.execAsync(`const done = arguments[0]; browser.permissions.getAll().then(done);`);
    out.statusProbe = await m.execAsync(`const done = arguments[0]; (async () => {
      const all = await browser.tabs.query({}); const [tab] = all.filter(t => /ttdevasthanams/.test(t.url || ""));
      if (!tab) { done({ allTabs: all.map(t => t.url) }); return; }
      done({ tabUrl: tab && tab.url, reply: await browser.tabs.sendMessage(tab.id, { type: "STATUS" }) }); })().catch(e => done({ error: String(e) }));`);
    await m.setContext("chrome");
    out.console = await m.exec(`return Services.console.getMessageArray().map(x => x.message).filter(t => /ttd|fill\.js|moz-extension|content script/i.test(t)).slice(-15);`);
    await m.setContext("content");
    await m.switchTo(h);
  }
  await m.click(await m.find("#ttdqf-fab"));
  await sleep(4000);
  out.status = await m.exec(`return document.getElementById('ttdqf-status')?.textContent`);
  out.domValues = await m.exec(`return [...document.querySelectorAll('input')].map(i => i.name + '=' + i.value)`);
  out.reactState = await m.exec(`return document.getElementById('state').textContent`);
  out.reactEvents = await m.exec(`return document.getElementById('events').textContent.split('\\n').length`);
  await m.screenshot(S + "out/page-after-fab.png");

  // Second path: the popup's message route (FILL via tabs.sendMessage) against a fresh form.
  await m.navigate("http://ttdevasthanams.ap.gov.in/pilgrim-details"); await sleep(800);
  const pageHandle = (await m.send("WebDriver:GetWindowHandle")).value;
  await m.newTab(); await m.navigate(popupUrl); await sleep(400);
  out.messageResult = await m.execAsync(`const done = arguments[0];
    (async () => { const [tab] = await browser.tabs.query({ url: "http://ttdevasthanams.ap.gov.in/*" });
      const { pilgrims, contact } = await browser.storage.local.get({ pilgrims: [], contact: {} });
      done(await browser.tabs.sendMessage(tab.id, { type: "FILL", pilgrims: pilgrims.filter(p => p.selected !== false), contact })); })().catch(e => done({ error: String(e) }));`);
  await m.switchTo(pageHandle);
  out.messageReactState = await m.exec(`return document.getElementById('state').textContent`);

  // Third path: passphrase protection. Turn it on in the popup, check nothing readable is left in
  // storage.local, lock, see the on-page button refuse, unlock in the popup, fill from the page again.
  const typeInto = async (css, text) => m.send("WebDriver:ElementSendKeys", { id: await m.find(css), text });
  await m.navigate(popupUrl); await sleep(400);
  await m.exec(`document.getElementById('security-section').open = true`);
  await typeInto('#enable-form [name="passphrase"]', "e2e-pass-123");
  await typeInto('#enable-form [name="confirm"]', "e2e-pass-123");
  await m.click(await m.find('#enable-form button[type="submit"]'));
  await sleep(3000); // PBKDF2 at 600k iterations
  out.afterEnableUrl = (await m.send("WebDriver:GetCurrentURL")).value;
  await m.screenshot(S + "out/popup-after-enable.png");
  out.afterEnableStatus = await m.exec(`return document.getElementById('fill-status')?.textContent`);
  out.vaultStorage = await m.execAsync(`const done = arguments[0]; browser.storage.local.get(null).then(all =>
    done({ keys: Object.keys(all).sort(), plain: /999912345676|Rama Krishna|517501/.test(JSON.stringify(all)) }));`);
  out.securityState = await m.exec(`return document.getElementById('security-state').textContent`);
  await m.click(await m.find("#lock-now")); await sleep(300);
  out.lockScreenShown = await m.exec(`return !document.getElementById('lock-screen').hidden && document.getElementById('main').hidden`);
  await m.navigate("http://ttdevasthanams.ap.gov.in/pilgrim-details"); await sleep(800);
  await m.click(await m.find("#ttdqf-fab")); await sleep(1000);
  out.lockedStatus = await m.exec(`return document.getElementById('ttdqf-status')?.textContent`);
  out.lockedDomValues = await m.exec(`return [...document.querySelectorAll('input')].filter(i => i.value).length`);
  await m.navigate(popupUrl); await sleep(400);
  await typeInto('#unlock-form [name="passphrase"]', "wrong-pass");
  await m.click(await m.find('#unlock-form button[type="submit"]')); await sleep(2500);
  out.wrongPassError = await m.exec(`return document.getElementById('unlock-error').textContent`);
  await m.exec(`document.querySelector('#unlock-form [name="passphrase"]').value = ""`);
  await typeInto('#unlock-form [name="passphrase"]', "e2e-pass-123");
  await m.click(await m.find('#unlock-form button[type="submit"]')); await sleep(3000);
  out.unlockedListNames = await m.exec(`return [...document.querySelectorAll('#pilgrim-list .who')].map(e => e.textContent)`);
  await m.screenshot(S + "out/popup-security.png");
  await m.navigate("http://ttdevasthanams.ap.gov.in/pilgrim-details"); await sleep(800);
  await m.click(await m.find("#ttdqf-fab")); await sleep(4000);
  out.vaultStatus = await m.exec(`return document.getElementById('ttdqf-status')?.textContent`);
  out.vaultReactState = await m.exec(`return document.getElementById('state').textContent`);

  // Fourth: the Srivani-shaped form (rows numbered from 1, native selects, ID type list filled after age).
  await m.navigate("http://ttdevasthanams.ap.gov.in/srivani"); await sleep(800);
  out.srivaniFab = !!(await m.exec(`return document.getElementById('ttdqf-fab')`));
  await m.click(await m.find("#ttdqf-fab")); await sleep(3000);
  out.srivaniStatus = await m.exec(`return document.getElementById('ttdqf-status')?.textContent`);
  out.srivaniState = await m.exec(`return document.getElementById('state').textContent`);

  // Fifth (0.3.1): the Arjitha seva slot-booking page on the main site, same form under a different path + query.
  await m.navigate("http://ttdevasthanams.ap.gov.in/arjitha-seva/slot-booking?section=pilgrim-details&flowIdentifier=arjitha-seva&flow=arjitha-seva"); await sleep(800);
  out.arjithaFab = !!(await m.exec(`return document.getElementById('ttdqf-fab')`));
  await m.click(await m.find("#ttdqf-fab")); await sleep(4000);
  out.arjithaStatus = await m.exec(`return document.getElementById('ttdqf-status')?.textContent`);
  out.arjithaState = await m.exec(`return document.getElementById('state').textContent`);

  // Sixth (0.3.2): the Tiruchanur SPAT page with the site's new field component that ignores untrusted events.
  await m.navigate("http://ttdevasthanams.ap.gov.in/spat/pilgrim-details"); await sleep(800);
  out.spatFab = !!(await m.exec(`return document.getElementById('ttdqf-fab')`));
  await m.click(await m.find("#ttdqf-fab")); await sleep(12000);
  out.spatStatus = await m.exec(`return document.getElementById('ttdqf-status')?.textContent`);
  out.spatState = await m.exec(`return document.getElementById('state').textContent`);
  out.spatTrusted = await m.exec(`return window.__trusted`);
  await m.screenshot(S + "out/spat.png");

  // Seventh (0.4.0): a profile ("Parents" = Sita only) chosen beside the on-page button fills exactly that group.
  await m.newTab(); await m.navigate(popupUrl); await sleep(400);
  out.profileSaved = await m.execAsync(`const done = arguments[0]; (async () => {
    const { pilgrims } = await globalThis.TTDQF.vault.read(browser);   // protection is on by now: read through the vault
    const sita = pilgrims.find(p => p.name === "Sita Devi");
    await browser.storage.local.set({ profiles: [{ id: "prof-parents", name: "Parents", pilgrimIds: [sita.id] }], activeProfile: "" });
    done(!!sita); })().catch(e => done(String(e)));`);
  await m.navigate("http://ttdevasthanams.ap.gov.in/pilgrim-details"); await sleep(1000);
  out.profileSelectOptions = await m.exec(`return [...document.querySelectorAll('#ttdqf-profile option')].map(o => o.textContent)`);
  await m.exec(`const s = document.getElementById('ttdqf-profile'); s.value = 'prof-parents'; s.dispatchEvent(new Event('change'));`); await sleep(300);
  await m.click(await m.find("#ttdqf-fab")); await sleep(5000);
  out.profileStatus = await m.exec(`return document.getElementById('ttdqf-status')?.textContent`);
  out.profileState = await m.exec(`return document.getElementById('state').textContent`);
  await m.screenshot(S + "out/profile.png");
  await m.navigate(popupUrl); await sleep(400);
  out.popupProfileValue = await m.exec(`return document.getElementById('profile-select').value + "|" + document.getElementById('profile-select').selectedOptions[0].textContent`);
  // Eighth (0.4.1): the Vaikunta Dwara Darshanam Electronic DIP form: own field names, one row until "Number of Persons" is chosen.
  await m.navigate("http://ttdevasthanams.ap.gov.in/seva-dip/seva-dip-form"); await sleep(800);
  out.dipFab = !!(await m.exec(`return document.getElementById('ttdqf-fab')`));
  await m.exec(`const s = document.getElementById('ttdqf-profile'); if (s) { s.value = ''; s.dispatchEvent(new Event('change')); }`); await sleep(300);
  await m.click(await m.find("#ttdqf-fab")); await sleep(14000);
  out.dipStatus = await m.exec(`return document.getElementById('ttdqf-status')?.textContent`);
  out.dipState = await m.exec(`return document.getElementById('state').textContent`);
  await m.screenshot(S + "out/seva-dip.png");
  // Ninth (0.4.1): a GROUP (profile "Family" = both pilgrims) chosen beside the on-page button fills the e-DIP form.
  await m.newTab(); await m.navigate(popupUrl); await sleep(400);
  out.dipGroupSaved = await m.execAsync(`const done = arguments[0]; (async () => {
    const { pilgrims } = await globalThis.TTDQF.vault.read(browser);
    await browser.storage.local.set({ profiles: [{ id: "prof-family", name: "Family", pilgrimIds: pilgrims.map(p => p.id) }], activeProfile: "" });
    done(pilgrims.length); })().catch(e => done(String(e)));`);
  await m.navigate("http://ttdevasthanams.ap.gov.in/seva-dip/seva-dip-form"); await sleep(1000);
  await m.exec(`const s = document.getElementById('ttdqf-profile'); s.value = 'prof-family'; s.dispatchEvent(new Event('change'));`); await sleep(300);
  await m.click(await m.find("#ttdqf-fab")); await sleep(14000);
  out.dipGroupStatus = await m.exec(`return document.getElementById('ttdqf-status')?.textContent`);
  out.dipGroupState = await m.exec(`return document.getElementById('state').textContent`);
  // Tenth/eleventh (0.4.1): a group of 4 fills all 4 rows (Vaikunta Dwara e-DIP allows 4); where the list stops at 02, 2 are filled.
  await m.newTab(); await m.navigate(popupUrl); await sleep(400);
  out.dip4Saved = await m.execAsync(`const done = arguments[0]; (async () => {
    const { pilgrims } = await globalThis.TTDQF.vault.read(browser);
    const more = [{ id: "p3", name: "Lakshmana Rao", age: "29", gender: "Male", idType: "Aadhaar Card", idNumber: "999912345697", selected: true },
                  { id: "p4", name: "Radha Rani", age: "27", gender: "Female", idType: "Passport", idNumber: "K1234567", selected: true }];
    const all = [...pilgrims.filter(p => !more.some(x => x.id === p.id)), ...more];
    await globalThis.TTDQF.vault.write(browser, { pilgrims: all });
    await browser.storage.local.set({ profiles: [{ id: "prof-four", name: "Four", pilgrimIds: all.map(p => p.id) }], activeProfile: "" });
    done(all.length); })().catch(e => done(String(e)));`);
  for (const [tag, url] of [["dip4", "/seva-dip/seva-dip-form"], ["dip2max", "/seva-dip/seva-dip-form?max=2"]]) {
    await m.navigate("http://ttdevasthanams.ap.gov.in" + url); await sleep(1000);
    await m.exec(`const s = document.getElementById('ttdqf-profile'); s.value = 'prof-four'; s.dispatchEvent(new Event('change'));`); await sleep(300);
    await m.click(await m.find("#ttdqf-fab")); await sleep(24000);
    out[tag + "Status"] = await m.exec(`return document.getElementById('ttdqf-status')?.textContent`);
    out[tag + "State"] = await m.exec(`return document.getElementById('state').textContent`);
  }
} catch (e) {
  out.error = String(e.stack || e);
} finally {
  if (KEEP_OPEN) {
    // Leave the filled page in front and detach so this process can exit while Firefox stays open.
    m.close(); ff.unref(); server.unref();
    console.error("Firefox left open with the extension loaded (temporary profile at " + profile + "). Mock page: http://ttdevasthanams.ap.gov.in/pilgrim-details  — close the window when done.");
  } else { await m.quit(); m.close(); ff.kill(); server.kill(); }
}
const filledBoth = (r) => r && r.ok && r.filled.length === 2 && r.warnings.length === 0;
const stateOk = (txt) => { try { const s = JSON.parse(txt); return s.rows[0].idProofNumber === "999912345676" && s.rows[1].gender === "Female" && s.general.pincode === "517501"; } catch { return false; } };
const vaultOk = out.vaultStorage?.keys?.includes("vault") && !out.vaultStorage.keys.includes("pilgrims") && out.vaultStorage.plain === false
  && out.lockScreenShown === true && /Locked/.test(out.lockedStatus || "") && out.lockedDomValues === 0
  && /Wrong/.test(out.wrongPassError || "") && out.unlockedListNames?.length === 2
  && /Filled 2 of 2/.test(out.vaultStatus || "") && stateOk(out.vaultReactState);
const srivaniOk = (() => { try { const s = JSON.parse(out.srivaniState); return out.srivaniFab && /Filled 2 of 2/.test(out.srivaniStatus || "")
  && s.fName1 === "Rama Krishna" && s.age1 === "34" && s.gender1 === "Male" && s.proofS1 === "aadhar" && s.proofId1 === "999912345676"
  && s.fName2 === "Sita Devi" && s.gender2 === "Female" && s.proofId2 === "999912345684"; } catch { return false; } })();
const spatOk = (() => { try { const s = JSON.parse(out.spatState); return out.spatFab && /Filled 2 of 2/.test(out.spatStatus || "") && stateOk(out.spatState)
  && s.rows[0].fname === "Rama Krishna" && s.rows[1].photoIdType === "Aadhaar Card" && Object.values(s.errs[0]).every((e) => e === "") && Object.values(s.errs[1]).every((e) => e === ""); } catch { return false; } })();
const profileOk = (() => { try { const s = JSON.parse(out.profileState); return out.profileSaved === true && out.profileSelectOptions?.length === 2 && /Filled 1 of 1/.test(out.profileStatus || "")
  && s.rows[0].fname === "Sita Devi" && s.rows[0].gender === "Female" && s.rows[1].fname === "" && out.popupProfileValue === "prof-parents|Parents (1)"; } catch { return false; } })();
const arjithaOk = out.arjithaFab && /Filled 2 of 2/.test(out.arjithaStatus || "") && stateOk(out.arjithaState) && !/Unrecognised/.test(out.arjithaStatus || "");   // the proven adapter, not the generic layer
const dipOk = (() => { try { const s = JSON.parse(out.dipState); return out.dipFab && /Filled 2 of 2/.test(out.dipStatus || "") && s.n === "02"
  && s.rows[0].name === "Rama Krishna" && s.rows[0].gender === "Male" && s.rows[0].idType === "Aadhaar Card" && s.rows[0].idNumber === "999912345676"
  && s.rows[1].name === "Sita Devi" && s.rows[1].gender === "Female" && s.rows[1].idNumber === "999912345684"
  && s.general.pilgrimEmail === "rama@example.in" && s.general.pilgrimCountry === "India" && s.general.pilgrimState === "Andhra Pradesh" && s.general.pilgrimPincode === "517501"; } catch { return false; } })();
out.dipOk = dipOk;
out.dipGroupOk = (() => { try { const s = JSON.parse(out.dipGroupState); return out.dipGroupSaved === 2 && /Filled 2 of 2/.test(out.dipGroupStatus || "") && s.n === "02"
  && s.rows[0].name === "Rama Krishna" && s.rows[1].name === "Sita Devi" && s.rows[1].idType === "Aadhaar Card"; } catch { return false; } })();
out.dip4Ok = (() => { try { const s = JSON.parse(out.dip4State); return out.dip4Saved === 4 && /Filled 4 of 4/.test(out.dip4Status || "") && s.n === "04"
  && s.rows[3].name === "Radha Rani" && s.rows[3].idType === "Passport" && s.rows[3].idNumber === "K1234567" && s.rows[2].gender === "Male"; } catch { return false; } })();
out.dip2maxOk = (() => { try { const s = JSON.parse(out.dip2maxState); return /Filled 2 of 4/.test(out.dip2maxStatus || "") && s.n === "02" && s.rows.length === 2 && s.rows[1].name === "Sita Devi"; } catch { return false; } })();
out.pass = !out.error && !!dipOk && !!out.dipGroupOk && !!out.dip4Ok && !!out.dip2maxOk && !!profileOk && !!spatOk && !!arjithaOk && !!srivaniOk && out.popupListNames?.length === 2 && /Filled 2 of 2/.test(out.status || "") && stateOk(out.reactState) && filledBoth(out.messageResult) && stateOk(out.messageReactState) && !!vaultOk;
console.log(JSON.stringify(out, null, 1));
console.log(out.pass ? "E2E PASS" : "E2E FAIL");
process.exit(out.pass ? 0 : 1);
