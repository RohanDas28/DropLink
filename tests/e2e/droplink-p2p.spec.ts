import { createHash } from "node:crypto";
import { expect, test, type Browser, type BrowserContext } from "@playwright/test";

function makeDeterministicBuffer(sizeBytes: number, seed: number): Buffer {
  const buf = Buffer.allocUnsafe(sizeBytes);
  let state = seed >>> 0;
  for (let i = 0; i < sizeBytes; i += 4) {
    state = (Math.imul(1664525, state) + 1013904223) >>> 0;
    const rem = Math.min(4, sizeBytes - i);
    for (let b = 0; b < rem; b++) {
      buf[i + b] = (state >>> (b * 8)) & 0xff;
    }
  }
  return buf;
}

async function createHeadlessPeerContext(browser: Browser): Promise<BrowserContext> {
  return browser.newContext({ acceptDownloads: true });
}

test.describe("DropLink Real Two-Browser WebRTC P2P E2E", () => {
  test("transfers a multi-MB file via dedicated waiting screen -> live dashboard with QR code & SHA-256 verification", async ({
    browser,
  }) => {
    const contextA = await createHeadlessPeerContext(browser);
    const contextB = await createHeadlessPeerContext(browser);
    const pageA = await contextA.newPage();
    const pageB = await contextB.newPage();

    const fileBytes = makeDeterministicBuffer(3 * 1024 * 1024 + 137, 0x20261130);
    const expectedSha = createHash("sha256").update(fileBytes).digest("hex");

    // Peer A opens DropLink, checks pre-transfer connection check, attaches file, and creates transfer session
    await pageA.goto("/");
    await expect(pageA.getByText("Send files. Not uploads.")).toBeVisible();
    await expect(pageA.getByTestId("pre-transfer-check")).toBeVisible();
    await expect(pageA.getByText("Browser compatibility")).toBeVisible();
    await expect(pageA.getByText("Network connection")).toBeVisible();
    await expect(pageA.getByText("Direct connection")).toBeVisible();
    await expect(pageA.getByText("Relay fallback")).toBeVisible();

    const assignedNameA = await pageA.getByPlaceholder("My Computer").inputValue();
    expect(assignedNameA.length).toBeGreaterThan(2);
    expect(assignedNameA).not.toBe("My Computer");
    await expect(pageA.locator("[data-sigil]").first()).toBeVisible();

    const fileInputA = pageA.locator('input[type="file"]').first();
    await fileInputA.setInputFiles({
      name: "airtel-test-payload.bin",
      mimeType: "application/octet-stream",
      buffer: fileBytes,
    });

    await pageA.getByTestId("create-transfer-btn").click();
    await pageA.waitForURL(/\/room\/[A-Za-z0-9_-]+#t=/);

    // Verify Dedicated Waiting Screen with QR code, Share link, Selected files, and Waiting status
    await expect(pageA.getByTestId("waiting-session-screen")).toBeVisible();
    await expect(pageA.getByRole("heading", { name: "Transfer session" })).toBeVisible();
    await expect(pageA.getByText("Ready to send")).toBeVisible();
    await expect(pageA.getByText("Share this link with the receiving device")).toBeVisible();
    await expect(pageA.getByTestId("session-qr-code")).toBeVisible();
    await expect(pageA.getByText("Scan to open on another device")).toBeVisible();
    await expect(pageA.getByTestId("selected-files-card")).toContainText("airtel-test-payload.bin");
    await expect(pageA.getByTestId("connection-status-card")).toContainText(
      "The recipient's connection status will appear here."
    );

    const shareUrl = await pageA.getByTestId("share-link-input").inputValue();
    expect(shareUrl).toContain("/room/");
    expect(shareUrl).toContain("#t=");

    // Peer B joins via shareable URL
    await pageB.goto(shareUrl);

    // Waiting screen transforms into Live Transfer Dashboard with plain-English Direct connection
    await expect(pageA.getByTestId("live-transfer-dashboard")).toBeVisible({
      timeout: 15_000,
    });
    await expect(pageA.getByTestId("connection-type-badge")).toContainText(
      "Direct connection"
    );
    await expect(pageB.getByTestId("connection-type-badge")).toContainText(
      "Direct connection"
    );
    await expect(pageA.getByTestId("connection-status-card")).toContainText(
      "Your devices are communicating directly. No relay is currently being used."
    );
    await expect(pageA.getByText("Overall transfer")).toBeVisible();
    await expect(pageA.getByText("Current speed")).toBeVisible();
    await expect(pageA.getByText("Estimated remaining")).toBeVisible();

    // Peer B sees transfer offer under Incoming Files and clicks Download
    await expect(pageB.getByText("airtel-test-payload.bin")).toBeVisible();
    const downloadPromise = pageB.waitForEvent("download", { timeout: 30_000 });
    await pageB.getByRole("button", { name: /^Download$/i }).click();

    // Both sides reach Completed, trigger real browser download, and show matching SHA-256
    const download = await downloadPromise;
    expect(download.suggestedFilename()).toBe("airtel-test-payload.bin");
    await expect(pageB.getByText("Integrity Verified")).toBeVisible({
      timeout: 30_000,
    });
    await expect(pageA.getByText("Integrity Verified")).toBeVisible({
      timeout: 30_000,
    });
    await expect(pageB.getByText(`SHA-256: ${expectedSha}`)).toBeVisible();
    await expect(pageA.getByText(`SHA-256: ${expectedSha}`)).toBeVisible();

    // Expand Diagnostics Panel on Peer B and verify key fields render
    await pageB.getByTestId("diagnostics-toggle").click();
    await expect(pageB.getByText("Selected ICE Candidate Pair")).toBeVisible();
    await expect(
      pageB.getByText("Standby (Direct Active)").or(pageB.getByText("Not Configured"))
    ).toBeVisible();

    // Check /transfers on Peer A (Sent tab + search) and Peer B (Received tab + local notice + clear)
    await pageA.goto("/transfers");
    await expect(pageA.getByTestId("local-history-notice")).toBeVisible();
    await expect(pageA.getByText(/Active session shortcut/i)).toHaveCount(0);
    await pageA.getByRole("tab", { name: /Sent/i }).click();
    await expect(pageA.getByText("airtel-test-payload.bin")).toBeVisible();
    await expect(pageA.getByText("Completed").first()).toBeVisible();

    await pageA.getByPlaceholder("Search by filename...").fill("nonexistent-xyz");
    await expect(pageA.getByText("airtel-test-payload.bin")).toHaveCount(0);
    await pageA.getByPlaceholder("Search by filename...").fill("airtel-test");
    await expect(pageA.getByText("airtel-test-payload.bin")).toBeVisible();

    await pageB.goto("/transfers");
    await pageB.getByRole("tab", { name: /Received/i }).click();
    await expect(pageB.getByText("airtel-test-payload.bin")).toBeVisible();
    await pageB.getByTestId("clear-history-btn").click();
    await pageB.getByTestId("confirm-clear-history-btn").click();
    await expect(pageB.getByText("No local transfer history yet")).toBeVisible();

    await contextA.close();
    await contextB.close();
  });

  test("supports simultaneous bidirectional transfers and password-protected rooms", async ({
    browser,
  }) => {
    const contextA = await createHeadlessPeerContext(browser);
    const contextB = await createHeadlessPeerContext(browser);
    const pageA = await contextA.newPage();
    const pageB = await contextB.newPage();

    const fileA = makeDeterministicBuffer(2 * 1024 * 1024 + 19, 0x11111111);
    const fileB = makeDeterministicBuffer(1536 * 1024 + 55, 0x22222222);
    const shaA = createHash("sha256").update(fileA).digest("hex");
    const shaB = createHash("sha256").update(fileB).digest("hex");

    // Peer A creates a password-protected room
    await pageA.goto("/");
    await pageA
      .getByPlaceholder("Link-token only")
      .fill("drop-secret-99");
    await pageA.getByTestId("create-transfer-btn").click();
    await pageA.waitForURL(/\/room\//);

    const shareUrl = await pageA.getByTestId("share-link-input").inputValue();

    // Peer B opens link, enters wrong password first -> error -> enters right password
    await pageB.goto(shareUrl);
    await expect(pageB.getByPlaceholder("Session password")).toBeVisible();
    await pageB.getByPlaceholder("Session password").fill("wrong-pass");
    await pageB.getByRole("button", { name: "Join Transfer" }).click();
    await expect(pageB.getByText(/Incorrect session password/i)).toBeVisible();

    await pageB.getByPlaceholder("Session password").fill("drop-secret-99");
    await pageB.getByRole("button", { name: "Join Transfer" }).click();

    await expect(pageA.getByTestId("connection-type-badge")).toContainText(
      "Direct connection"
    );
    await expect(pageB.getByTestId("connection-type-badge")).toContainText(
      "Direct connection"
    );

    // Both A and B drop files simultaneously
    await pageA.locator('input[type="file"]').first().setInputFiles({
      name: "from-a.bin",
      mimeType: "application/octet-stream",
      buffer: fileA,
    });
    await pageB.locator('input[type="file"]').first().setInputFiles({
      name: "from-b.bin",
      mimeType: "application/octet-stream",
      buffer: fileB,
    });

    // Accept both incoming offers
    await expect(pageB.getByText("from-a.bin")).toBeVisible();
    await expect(pageA.getByText("from-b.bin")).toBeVisible();

    await pageB.getByRole("button", { name: /^Download$/i }).click();
    await pageA.getByRole("button", { name: /^Download$/i }).click();

    // Verify both hashes completed cleanly
    await expect(pageB.getByText(`SHA-256: ${shaA}`)).toBeVisible({
      timeout: 30_000,
    });
    await expect(pageA.getByText(`SHA-256: ${shaB}`)).toBeVisible({
      timeout: 30_000,
    });

    await contextA.close();
    await contextB.close();
  });

  test("supports pause, resume, interrupted history reopen, and session termination", async ({
    browser,
  }) => {
    const contextA = await createHeadlessPeerContext(browser);
    const contextB = await createHeadlessPeerContext(browser);
    const pageA = await contextA.newPage();
    const pageB = await contextB.newPage();

    const fileBytes = makeDeterministicBuffer(12 * 1024 * 1024 + 511, 0xabcdef01);
    const expectedSha = createHash("sha256").update(fileBytes).digest("hex");

    await pageA.goto("/");
    await pageA.getByTestId("create-transfer-btn").click();
    await pageA.waitForURL(/\/room\//);
    const shareUrl = await pageA.getByTestId("share-link-input").inputValue();

    await pageB.goto(shareUrl);
    await expect(pageA.getByTestId("connection-type-badge")).toContainText(
      "Direct connection"
    );

    // Switch chunk size to 64 KB via Diagnostics so transfer takes enough time to observe Pause/Resume cleanly
    await pageA.getByTestId("diagnostics-toggle").click();
    await pageA.getByTestId("chunk-size-select").click();
    await pageA.getByRole("option", { name: "64.0 KB" }).click();

    await pageA.locator('input[type="file"]').first().setInputFiles({
      name: "pause-resume-test.bin",
      mimeType: "application/octet-stream",
      buffer: fileBytes,
    });

    await expect(pageB.getByText("pause-resume-test.bin")).toBeVisible();
    await pageB.getByRole("button", { name: /^Download$/i }).click();

    const pauseBtn = pageB.getByRole("button", { name: "Pause", exact: true });
    await expect(pauseBtn).toBeVisible({ timeout: 5_000 });
    await pauseBtn.click();
    await expect(pageB.getByText(/Paused/i).first()).toBeVisible();

    // Navigate Peer B to /transfers -> verify Interrupted status + Reopen button -> reopen & complete
    await pageB.goto("/transfers");
    await pageB.getByRole("tab", { name: /Received/i }).click();
    await expect(pageB.getByText("pause-resume-test.bin")).toBeVisible();
    await expect(pageB.getByText("Interrupted").first()).toBeVisible();
    await pageB.getByRole("button", { name: "Reopen" }).first().click();
    await pageB.waitForURL(/\/room\/[A-Za-z0-9_-]+#t=/);

    const resumeDownloadBtn = pageB.getByRole("button", {
      name: /Resume/i,
    });
    await expect(resumeDownloadBtn.first()).toBeVisible({ timeout: 15_000 });
    await resumeDownloadBtn.first().click();

    await expect(pageB.getByText(`SHA-256: ${expectedSha}`)).toBeVisible({
      timeout: 30_000,
    });
    await expect(pageA.getByText(`SHA-256: ${expectedSha}`)).toBeVisible({
      timeout: 30_000,
    });

    // End session from Peer A -> Peer B receives Session Unavailable
    await pageA.getByRole("button", { name: "End Session" }).click();
    await expect(pageB.getByText("Session Unavailable")).toBeVisible();

    await contextA.close();
    await contextB.close();
  });

  test("reconnects WebRTC cleanly after browser page reload and renders /receive history", async ({
    browser,
  }) => {
    const contextA = await createHeadlessPeerContext(browser);
    const contextB = await createHeadlessPeerContext(browser);
    const pageA = await contextA.newPage();
    const pageB = await contextB.newPage();

    await pageA.goto("/");
    await pageA.getByTestId("create-transfer-btn").click();
    await pageA.waitForURL(/\/room\//);
    const shareUrl = await pageA.getByTestId("share-link-input").inputValue();

    await pageB.goto(shareUrl);
    await expect(pageA.getByTestId("connection-type-badge")).toContainText(
      "Direct connection"
    );

    // Peer B refreshes the browser tab -> must automatically reclaim session via reconnectToken and re-establish P2P
    await pageB.reload();
    await expect(pageB.getByTestId("connection-type-badge")).toContainText(
      "Direct connection",
      { timeout: 20_000 }
    );
    await expect(pageA.getByTestId("connection-type-badge")).toContainText(
      "Direct connection",
      { timeout: 20_000 }
    );

    // Verify transfer still succeeds after reload reconnection
    const fileBytes = makeDeterministicBuffer(1024 * 1024 + 77, 0x77777777);
    const expectedSha = createHash("sha256").update(fileBytes).digest("hex");
    await pageA.locator('input[type="file"]').first().setInputFiles({
      name: "post-reload.bin",
      mimeType: "application/octet-stream",
      buffer: fileBytes,
    });
    await expect(pageB.getByText("post-reload.bin")).toBeVisible();
    await pageB.getByRole("button", { name: /^Download$/i }).click();
    await expect(pageB.getByText(`SHA-256: ${expectedSha}`)).toBeVisible({
      timeout: 30_000,
    });

    // Visit /receive page on Peer B and verify IndexedDB history renders
    await pageB.goto("/receive");
    await expect(pageB.getByText("post-reload.bin")).toBeVisible();

    await contextA.close();
    await contextB.close();
  });

  test("supports expanding room capacity live and transferring files in a 3-peer mesh", async ({
    browser,
  }) => {
    const contextA = await createHeadlessPeerContext(browser);
    const contextB = await createHeadlessPeerContext(browser);
    const contextC = await createHeadlessPeerContext(browser);
    const pageA = await contextA.newPage();
    const pageB = await contextB.newPage();
    const pageC = await contextC.newPage();

    const fileBytes = makeDeterministicBuffer(
      1536 * 1024 + 99,
      0x33333333
    );
    const expectedSha = createHash("sha256").update(fileBytes).digest("hex");

    // Host A creates default 2-person room, then expands capacity to 3 people live
    await pageA.goto("/");
    await pageA.getByTestId("create-transfer-btn").click();
    await pageA.waitForURL(/\/room\//);
    const shareUrl = await pageA.getByTestId("share-link-input").inputValue();

    await expect(pageA.getByTestId("room-capacity-badge")).toContainText(
      "1 / 2 people"
    );
    await pageA.getByTestId("increase-capacity-btn").click();
    await expect(pageA.getByTestId("room-capacity-badge")).toContainText(
      "1 / 3 people"
    );

    // Peer B and Peer C both join
    await pageB.goto(shareUrl);
    await pageC.goto(shareUrl);

    await expect(pageA.getByTestId("room-capacity-badge")).toContainText(
      "3 / 3 people",
      { timeout: 15_000 }
    );
    await expect(pageA.getByTestId("mesh-peers-grid")).toBeVisible();
    await expect(pageA.getByTestId("connection-type-badge")).toContainText(
      "Direct connection"
    );
    await expect(pageB.getByTestId("connection-type-badge")).toContainText(
      "Direct connection"
    );
    await expect(pageC.getByTestId("connection-type-badge")).toContainText(
      "Direct connection"
    );

    // Host drops a file -> both Peer B and Peer C see Download button and receive it
    await pageA.locator('input[type="file"]').first().setInputFiles({
      name: "mesh-broadcast.bin",
      mimeType: "application/octet-stream",
      buffer: fileBytes,
    });

    await expect(pageB.getByText("mesh-broadcast.bin")).toBeVisible({
      timeout: 15_000,
    });
    await expect(pageC.getByText("mesh-broadcast.bin")).toBeVisible({
      timeout: 15_000,
    });

    await pageB.getByRole("button", { name: /^Download$/i }).click();
    await pageC.getByRole("button", { name: /^Download$/i }).click();

    await expect(pageB.getByText(`SHA-256: ${expectedSha}`)).toBeVisible({
      timeout: 30_000,
    });
    await expect(pageC.getByText(`SHA-256: ${expectedSha}`)).toBeVisible({
      timeout: 30_000,
    });

    await contextA.close();
    await contextB.close();
    await contextC.close();
  });

  test("displays waiting screen while sleeping signalling server wakes up", async ({
    browser,
  }) => {
    const context = await createHeadlessPeerContext(browser);
    const page = await context.newPage();

    let healthCalls = 0;
    await page.route("**/127.0.0.1:18080/health", async (route) => {
      healthCalls++;
      if (healthCalls <= 2) {
        await new Promise((r) => setTimeout(r, 900));
        await route.fulfill({ status: 503, body: "Booting" });
        return;
      }
      await route.continue();
    });

    await page.goto("/");
    await page.getByTestId("create-transfer-btn").click();
    await expect(page.getByTestId("server-wake-screen")).toBeVisible({
      timeout: 5_000,
    });
    await expect(
      page.getByText("Waking up transfer server...")
    ).toBeVisible();

    // Once health returns 200 OK, proceeds straight to /room/...
    await page.waitForURL(/\/room\/[A-Za-z0-9_-]+#t=/, { timeout: 15_000 });
    await expect(page.getByTestId("waiting-session-screen")).toBeVisible();

    await context.close();
  });

  test("verifies clean copy, routes, settings persistence, theme toggle, and mobile responsiveness", async ({
    browser,
  }) => {
    const context = await createHeadlessPeerContext(browser);
    const page = await context.newPage();
    const errors: string[] = [];
    page.on("pageerror", (e) => errors.push(e.message));

    // Desktop full-bleed check across all 5 routes
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto("/");
    await expect(page.getByText("Send files.")).toBeVisible();
    await expect(page.getByText("Not uploads.")).toBeVisible();

    // Verify footer copy & no duplicate portfolio/website links
    await expect(page.getByText("Built by Rohan Das")).toBeVisible();
    await expect(
      page.getByText("Files move between devices, not through a cloud drive.").first()
    ).toBeVisible();
    await expect(page.getByRole("link", { name: "Portfolio" })).toHaveAttribute(
      "href",
      "https://rohandas28.github.io/"
    );
    await expect(page.getByRole("link", { name: "GitHub" })).toBeVisible();
    await expect(page.getByRole("link", { name: "YouTube" })).toBeVisible();
    await expect(page.getByRole("link", { name: "Website" })).toHaveCount(0);
    await expect(page.getByText(/20\s*\+?\s*GB/i)).toHaveCount(0);
    await expect(page.getByTestId("theme-toggle-btn")).toBeVisible();

    // Verify custom DropLink logo, manifest, favicon, OG & Twitter meta tags
    const logoLoaded = await page
      .getByAltText("DropLink logo")
      .first()
      .evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth > 0);
    expect(logoLoaded).toBe(true);

    const ogImageContent = await page
      .locator('meta[property="og:image"]')
      .getAttribute("content");
    const twitterImageContent = await page
      .locator('meta[name="twitter:image"]')
      .getAttribute("content");
    const manifestHref = await page
      .locator('link[rel="manifest"]')
      .getAttribute("href");
    expect(ogImageContent).toContain("/opengraph-image.png");
    expect(twitterImageContent).toContain("/twitter-image.png");
    expect(manifestHref).toContain("/manifest.webmanifest");

    for (const assetUrl of [
      "/brand/droplink-logo.png",
      "/brand/og-image.png",
      "/brand/twitter-image.png",
      "/opengraph-image.png",
      "/twitter-image.png",
    ]) {
      const res = await page.request.get(assetUrl);
      expect(res.status(), assetUrl).toBe(200);
    }

    const fullBleedWidth = await page.evaluate(
      () => document.documentElement.clientWidth
    );
    expect(fullBleedWidth).toBe(1280);

    // Verify animations are active on folder illustration
    const folderAnim = await page
      .locator(".animate-folder-float")
      .first()
      .evaluate((el) => getComputedStyle(el).animationName);
    expect(folderAnim).toContain("folder-float");

    // Navigate Receive -> Join -> Transfers -> Settings
    await page.getByRole("link", { name: "Receive", exact: true }).click();
    await expect(page).toHaveURL(/\/receive$/);
    await expect(page.getByRole("heading", { name: "Receive & Resume" })).toBeVisible();

    await page.getByRole("link", { name: "Join", exact: true }).click();
    await expect(page).toHaveURL(/\/join$/);
    await expect(page.getByRole("heading", { name: "Join Transfer" })).toBeVisible();

    await page.getByRole("link", { name: "Transfers", exact: true }).click();
    await expect(page).toHaveURL(/\/transfers$/);
    await expect(page.getByRole("heading", { name: "Transfers" })).toBeVisible();
    await expect(page.getByText(/Active session shortcut/i)).toHaveCount(0);
    await expect(page.getByTestId("local-history-notice")).toBeVisible();

    await page.getByRole("link", { name: "Settings", exact: true }).click();
    await expect(page).toHaveURL(/\/settings$/);
    await expect(page.getByRole("heading", { name: "Settings" })).toBeVisible();

    // Ensure technical implementation details are absent from main Settings screen
    await expect(page.getByText("Capabilities & NAT")).toHaveCount(0);
    await expect(page.getByText("Extra hash verification on every chunk")).toHaveCount(0);
    await expect(page.getByText(/Direct WebRTC mesh file transfers/i)).toHaveCount(0);
    await expect(
      page.getByText("Files move between devices, not through a cloud drive.").first()
    ).toBeVisible();

    // Test custom ThemedSelect dropdown & ThemedSwitch in dark mode + verify contrast
    await page.getByTestId("settings-chunk-select").click();
    const darkOption = page.getByRole("option", { name: "512.0 KB" });
    await expect(darkOption).toBeVisible();
    const darkColors = await page.locator('[role="listbox"]').evaluate((el) => {
      const s = getComputedStyle(el);
      return { bg: s.backgroundColor, color: s.color };
    });
    expect(darkColors.bg).not.toBe("rgba(0, 0, 0, 0)");
    await darkOption.click();

    await page.getByRole("switch", { name: /Relay fallback/i }).click();

    // Persist settings
    const nameInput = page.locator('input[type="text"]').first();
    await nameInput.fill("Airtel Studio PC");
    await expect(page.getByText("Saved")).toBeVisible();

    // Toggle Light/Dark mode, verify custom dropdown contrast in light mode, and verify reload persistence
    await page.getByRole("button", { name: /Switch to light mode/i }).click();
    await expect(page.locator("html")).not.toHaveClass(/dark/);
    await page.getByTestId("settings-mode-select").click();
    await expect(page.getByRole("option", { name: /Max Throughput/i })).toBeVisible();
    await page.getByRole("option", { name: /Max Throughput/i }).click();

    await page.reload();
    await expect(page.locator("html")).not.toHaveClass(/dark/);
    await page.getByRole("button", { name: /Switch to dark mode/i }).click();
    await expect(page.locator("html")).toHaveClass(/dark/);

    // Verify Display Name persisted on home screen
    await page.getByRole("link", { name: "Send", exact: true }).click();
    await expect(page.getByPlaceholder("My Computer")).toHaveValue("Airtel Studio PC");

    // Mobile responsiveness check (375x812) - no horizontal overflow & mobile drawer/theme toggle work
    await page.setViewportSize({ width: 375, height: 812 });
    const hasOverflow = await page.evaluate(
      () => document.documentElement.scrollWidth > document.documentElement.clientWidth
    );
    expect(hasOverflow).toBe(false);
    await expect(page.getByTestId("theme-toggle-btn")).toBeVisible();

    await page.getByRole("button", { name: "Open navigation" }).click();
    await expect(page.getByRole("button", { name: "Close navigation" })).toBeVisible();
    await page.getByRole("button", { name: "Close navigation" }).click();

    expect(errors).toEqual([]);
    await context.close();
  });
});
