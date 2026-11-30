import { chromium } from 'playwright';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';

function parseArgs(argv) {
  const args = {
    url: '',
    mode: 'course',
    profileDir: '',
    outFile: '',
    headless: false,
  };

  for (let i = 2; i < argv.length; i++) {
    const key = argv[i];
    const val = argv[i + 1];
    if (key === '--url' && val) {
      args.url = val;
      i++;
    } else if (key === '--mode' && val) {
      args.mode = val.toLowerCase();
      i++;
    } else if (key === '--profile' && val) {
      args.profileDir = val;
      i++;
    } else if (key === '--out' && val) {
      args.outFile = val;
      i++;
    } else if (key === '--headless') {
      args.headless = true;
    }
  }

  if (!args.url || !args.outFile || !args.profileDir) {
    console.error('Usage: node scrape-streams.mjs --url <URL> --mode <single|course> --profile <DIR> --out <JSON_FILE> [--headless]');
    process.exit(1);
  }
  return args;
}

function waitForEnter(promptText) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    rl.question(promptText, () => {
      rl.close();
      resolve();
    });
  });
}

async function ensureLoggedIn(page, targetUrl) {
  const hasLesson = await page.locator('.lesson-title, video').first().isVisible({ timeout: 8000 }).catch(() => false);
  if (hasLesson) return;

  console.log('\n[Auth] Lesson content not detected (login may be required).');
  console.log('[Auth] Please log in inside the opened browser window.');
  await waitForEnter('[Auth] Press ENTER here once you are logged in... ');

  if (!page.url().includes(new URL(targetUrl).pathname)) {
    await page.goto(targetUrl, { waitUntil: 'domcontentloaded' });
  }
  await page.locator('.lesson-title, video').first().waitFor({ state: 'visible', timeout: 20000 });
}

async function captureLessonStreams(page, lessonUrl, expectedTitle) {
  let videoM3u8 = null;
  let audioM3u8 = null;
  let masterM3u8 = null;

  const onRequestOrResponse = (url) => {
    if (!url || !url.includes('.m3u8')) return;

    if (/[?&]st=video\b/i.test(url)) {
      if (!videoM3u8) videoM3u8 = url;
    } else if (/[?&]st=audio\b/i.test(url)) {
      if (!audioM3u8) audioM3u8 = url;
    } else if (/(master|playlist)\.m3u8/i.test(url)) {
      if (!masterM3u8) masterM3u8 = url;
    }
  };

  const reqHandler = (req) => onRequestOrResponse(req.url());
  const resHandler = (res) => onRequestOrResponse(res.url());

  page.on('request', reqHandler);
  page.on('response', resHandler);

  try {
    await page.goto(lessonUrl, { waitUntil: 'domcontentloaded' });
    await page.locator('.lesson-title, video').first().waitFor({ state: 'visible', timeout: 20000 }).catch(() => {});

    // Wait up to 20s for both video & audio (or master) m3u8 URLs
    const deadline = Date.now() + 20000;
    let triedPlay = false;

    while (Date.now() < deadline) {
      if (videoM3u8 && audioM3u8) break;
      if (!triedPlay && Date.now() > deadline - 15000) {
        triedPlay = true;
        // Nudge Bitmovin player if it hasn't started fetching streams yet
        const playBtn = page.locator('.bmpui-ui-playbacktogglebutton, button[aria-label*="Play" i], video').first();
        if (await playBtn.isVisible().catch(() => false)) {
          await playBtn.click({ force: true }).catch(() => {});
        }
      }
      await page.waitForTimeout(400);
    }

    const pageTitle = await page.locator('.lesson-title').first().innerText().catch(() => '');
    const title = (expectedTitle || pageTitle || 'Lesson').replace(/\s+/g, ' ').trim();

    return {
      title,
      lessonUrl,
      referer: page.url(),
      videoM3u8,
      audioM3u8,
      masterM3u8,
    };
  } finally {
    page.off('request', reqHandler);
    page.off('response', resHandler);
  }
}

async function getCourseLessons(page) {
  // Target only the course playlist container (exclude the "Recommended For You" sidebar list)
  const sidebarLinks = page.locator('.playback-single-layout__sidebar .sidebar-list__container:has(.sidebar-list-header) a.item_card_horizontal__info');
  await sidebarLinks.first().waitFor({ state: 'visible', timeout: 10000 }).catch(() => {});

  const raw = await sidebarLinks.evaluateAll((anchors) =>
    anchors.map((a) => ({
      href: a.getAttribute('href') || '',
      title: (a.querySelector('.item_card_horizontal__title')?.textContent || '').replace(/\s+/g, ' ').trim(),
    }))
  );

  const seen = new Set();
  const lessons = [];
  const base = page.url();

  for (const item of raw) {
    if (!item.href) continue;
    const absUrl = new URL(item.href, base).toString();
    if (seen.has(absUrl)) continue;
    seen.add(absUrl);
    lessons.push({
      index: lessons.length + 1,
      title: item.title || `Lesson ${lessons.length + 1}`,
      url: absUrl,
    });
  }

  return lessons;
}

async function main() {
  const args = parseArgs(process.argv);
  fs.mkdirSync(args.profileDir, { recursive: true });
  fs.mkdirSync(path.dirname(args.outFile), { recursive: true });

  const context = await chromium.launchPersistentContext(args.profileDir, {
    headless: args.headless,
    viewport: { width: 1440, height: 900 },
    timeout: 20000,
  });

  const page = context.pages()[0] || (await context.newPage());

  try {
    console.log(`[Playwright] Opening: ${args.url}`);
    await page.goto(args.url, { waitUntil: 'domcontentloaded' });
    await ensureLoggedIn(page, args.url);

    let lessons = [];
    if (args.mode === 'single') {
      const title = await page.locator('.lesson-title').first().innerText().catch(() => 'Lesson');
      lessons = [{ index: 1, title: title.replace(/\s+/g, ' ').trim(), url: page.url() }];
    } else {
      lessons = await getCourseLessons(page);
      if (lessons.length === 0) {
        console.warn('[Playwright] Sidebar lesson list not found; falling back to single lesson mode.');
        const title = await page.locator('.lesson-title').first().innerText().catch(() => 'Lesson');
        lessons = [{ index: 1, title: title.replace(/\s+/g, ' ').trim(), url: page.url() }];
      } else {
        console.log(`[Playwright] Found ${lessons.length} lessons in course.`);
      }
    }

    const results = [];
    for (const lesson of lessons) {
      console.log(`[Playwright] (${lesson.index}/${lessons.length}) Capturing streams for: ${lesson.title}`);
      const captured = await captureLessonStreams(page, lesson.url, lesson.title);
      results.push({ index: lesson.index, ...captured });
      console.log(
        `  -> video: ${captured.videoM3u8 ? 'OK' : 'MISSING'}, audio: ${captured.audioM3u8 ? 'OK' : 'MISSING'}${
          !captured.videoM3u8 && captured.masterM3u8 ? ' (master m3u8 found)' : ''
        }`
      );
    }

    fs.writeFileSync(args.outFile, JSON.stringify(results, null, 2), 'utf8');
    console.log(`[Playwright] Saved manifest to ${args.outFile}`);
  } finally {
    await context.close();
  }
}

main().catch((err) => {
  console.error('[Playwright] Fatal error:', err);
  process.exit(1);
});
