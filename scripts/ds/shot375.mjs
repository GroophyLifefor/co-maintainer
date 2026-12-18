// Phone screenshot (375 wide, mobile) of one page, cropped to its top: node shot375.mjs <url> <out.png> <height> [light|dark] [width]
// A theme sets data-theme on <html> after the load, a width of 768 or more is a desktop shot. Its own Chrome on a
// free port with its own folder (chrome-cdp.mjs), so several shots and audits can run at once.
import fs from "node:fs";
import { launch, sleep } from "./chrome-cdp.mjs";
const [url, out, height = "900", theme = "", width = "375"] =
  process.argv.slice(2);
const { send, close } = await launch({ tag: "shot" });
const w = Number(width);
await send("Emulation.setDeviceMetricsOverride", {
  width: w,
  height: Number(height),
  deviceScaleFactor: w < 768 ? 2 : 1,
  mobile: w < 768,
});
await send("Page.navigate", { url });
await sleep(1200);
if (theme) {
  await send("Runtime.evaluate", {
    expression: `document.documentElement.setAttribute('data-theme', ${JSON.stringify(theme)})`,
  });
  await sleep(300);
}
const { result } = await send("Page.captureScreenshot", { format: "png" });
fs.writeFileSync(out, Buffer.from(result.data, "base64"));
await close();
