import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test, type Page } from '@playwright/test';
import { splitMarkdown } from '../src/note/split';

const corpus = process.env.BRAINZ_EDITOR_CORPUS ?? join(dirname(fileURLToPath(import.meta.url)), '../../../crates/brainz_editor/tests/corpus');
const files = (() => { try { return readdirSync(corpus).filter(name => name.endsWith('.md')).sort(); } catch { return []; } })();

type NoteHarness = { load(markdown: string, readOnly?: boolean): Promise<void>; render(): Promise<string> };
const harness = (page: Page) => page.waitForFunction(() => Boolean((window as unknown as { __brainzNote?: unknown }).__brainzNote));

async function open(page: Page) {
  await page.goto('/note.html');
  await harness(page);
  await expect(page.locator('affine-paragraph').first()).toBeVisible();
}

/** Puts the caret after the last character of the given text. */
async function clickEnd(page: Page, text: string) {
  const target = page.getByText(text, { exact: true });
  const box = (await target.boundingBox())!;
  await target.click({ position: { x: box.width - 1, y: box.height / 2 } });
  // BlockSuite syncs its selection from the click asynchronously; keys sent
  // before that reach the browser's own contenteditable handling.
  await page.waitForTimeout(200);
}

async function roundTrip(page: Page, markdown: string) {
  return page.evaluate(async source => {
    const note = (window as unknown as { __brainzNote: NoteHarness }).__brainzNote;
    await note.load(source);
    return note.render();
  }, markdown);
}

test('untouched notes come back byte-for-byte', async ({ page }) => {
  test.skip(files.length === 0, 'corpus lives in the Brainz repo');
  await open(page);
  const mismatched: string[] = [];
  for (const name of files) {
    const source = readFileSync(join(corpus, name), 'utf8');
    if (await roundTrip(page, source) !== source) mismatched.push(name);
  }
  expect(mismatched).toEqual([]);
});

test('typing into one paragraph rewrites only that paragraph', async ({ page }) => {
  await open(page);
  const source = '---\ntags: [x]\n---\n\n# Plan\n\nFirst   line  with *odd*   spacing.\n\nSecond paragraph.\n\n* star list\n* kept as is\n';
  expect(await roundTrip(page, source)).toBe(source);
  await clickEnd(page, 'Second paragraph.');
  await page.keyboard.type(' More words.');
  const output = await page.evaluate(() => (window as unknown as { __brainzNote: NoteHarness }).__brainzNote.render());
  expect(output).toBe(source.replace('Second paragraph.', 'Second paragraph. More words.'));
});

test('navigation keys delivered as text never reach the note', async ({ page }) => {
  await open(page);
  const source = '# Plan\n\nSecond paragraph.\n';
  expect(await roundTrip(page, source)).toBe(source);
  await clickEnd(page, 'Second paragraph.');
  for (const text of ['\u0001', '\u0004', '\uF700', '\uF729']) await page.keyboard.insertText(text);
  await page.keyboard.type(' Still typing.');
  const output = await page.evaluate(() => (window as unknown as { __brainzNote: NoteHarness }).__brainzNote.render());
  expect(output).toBe(source.replace('Second paragraph.', 'Second paragraph. Still typing.'));
});

for (const [shortcut, expected] of [['Meta+b', '**Words**'], ['Meta+i', '*Words*'], ['Meta+e', '`Words`'], ['Meta+Shift+s', '~~Words~~']]) {
  test(`standard formatting ${shortcut} and undo edit the selected note text`, async ({ page }) => {
    await open(page);
    const render = () => page.evaluate(() => (window as unknown as { __brainzNote: NoteHarness }).__brainzNote.render());
    await roundTrip(page, 'Words\n');
    await clickEnd(page, 'Words');
    await page.keyboard.press('Meta+Shift+ArrowLeft');
    await expect.poll(() => page.evaluate(() => (window.__brainzNote as { editor: { std: { selection: { find(type: string): { from: { length: number } } | undefined } } } }).editor.std.selection.find('text')?.from.length)).toBe(5);
    await page.keyboard.press(shortcut);
    await expect.poll(render).toContain(expected);
    await page.keyboard.press('Meta+z');
    await expect.poll(render).toBe('Words\n');
    await page.keyboard.press('Meta+Shift+z');
    await expect.poll(render).toContain(expected);
  });
}

test('note text keeps an I-beam cursor while selecting and controls keep their pointer', async ({ page }) => {
  await open(page);
  await roundTrip(page, 'Select these words\n');
  const text = page.getByText('Select these words', { exact: true });
  await text.hover();
  await expect(text).toHaveCSS('cursor', 'text');
  const box = (await text.boundingBox())!;
  await page.mouse.move(box.x + 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width - 2, box.y + box.height / 2, { steps: 8 });
  await expect(text).toHaveCSS('cursor', 'text');
  await page.mouse.up();
  await expect.poll(() => page.evaluate(() => window.getSelection()?.toString())).toContain('these');
  await expect(page.locator('.source-toggle')).toHaveCSS('cursor', 'pointer');
});

for (const withBacklinks of [false, true]) {
  test(`the end of a long note accepts mouse selection and typing${withBacklinks ? ' with backlinks' : ''}`, async ({ page }) => {
    await page.setViewportSize({ width: 1100, height: 400 });
    await open(page);
    const source = Array.from({ length: 35 }, (_, index) => `Paragraph ${index} with selectable words`).join('\n\n') + '\n';
    await roundTrip(page, source);
    if (withBacklinks) await page.evaluate(() => window.brainzNote!.receive({ type: 'backlinks', items: [{ path: 'other.md', title: 'Other note', snippet: 'A reference' }] }));
    const last = page.getByText('Paragraph 34 with selectable words', { exact: true });
    await last.scrollIntoViewIfNeeded();
    const box = (await last.boundingBox())!;
    await page.mouse.move(box.x + 2, box.y + box.height / 2);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width - 2, box.y + box.height / 2, { steps: 10 });
    await page.mouse.up();
    await expect.poll(() => page.evaluate(() => window.getSelection()?.toString())).toContain('selectable');
    await page.keyboard.type('Edited at the bottom');
    const render = () => page.evaluate(() => (window.__brainzNote as NoteHarness).render());
    await expect.poll(render).toContain('Edited at the bottom');
    await expect.poll(render).toContain('Paragraph 0 with selectable words');
    await expect(page.locator('#note')).toHaveJSProperty('scrollTop', 0);
    if (withBacklinks) {
      await page.locator('.backlink').scrollIntoViewIfNeeded();
      await expect(page.locator('.backlink')).toBeInViewport();
      expect(await render()).not.toContain('A reference');
    }
  });
}

test('paragraph grips reorder blocks, save the order, and support undo', async ({ page }) => {
  await open(page);
  const source = 'First paragraph\n\nSecond paragraph\n\nThird paragraph\n';
  await roundTrip(page, source);
  await page.getByText('First paragraph', { exact: true }).hover();
  const grip = page.locator('.affine-drag-handle-container');
  await expect(grip).toBeVisible();
  await expect(page.locator('.affine-drag-handle-grabber')).toHaveCSS('width', '12px');
  const third = page.locator('affine-paragraph').last();
  const box = (await third.boundingBox())!;
  await grip.hover();
  await page.mouse.down();
  await page.mouse.move(box.x + 50, box.y + box.height - 2, { steps: 15 });
  // The engine computes the drop position on the next animation frame.
  await expect.poll(() => page.evaluate(() => (document.querySelector('affine-drag-handle-widget') as unknown as { dropType: string }).dropType)).toBe('after');
  await page.mouse.move(box.x + 50, box.y + box.height - 1);
  await page.mouse.up();
  const render = () => page.evaluate(() => (window.__brainzNote as NoteHarness).render());
  await expect.poll(render).toBe('Second paragraph\n\nThird paragraph\n\nFirst paragraph\n');
  await page.locator('editor-host').focus();
  await page.keyboard.press('Meta+z');
  await expect.poll(render).toBe(source);
  await page.keyboard.press('Meta+Shift+z');
  const moved = 'Second paragraph\n\nThird paragraph\n\nFirst paragraph\n';
  await expect.poll(render).toBe(moved);
  expect(await roundTrip(page, moved)).toBe(moved);
  await expect(page.locator('affine-paragraph').first()).toContainText('Second paragraph');
});

test('dollar amounts stay text, before and after an edit', async ({ page }) => {
  await open(page);
  const source = '# Plan\n\nPaid $1,524.68 today: $1,434.99 subtotal.\n\nSecond paragraph.\n';
  expect(await roundTrip(page, source)).toBe(source);
  await expect(page.getByText('Paid $1,524.68 today: $1,434.99 subtotal.', { exact: true })).toBeVisible();
  await clickEnd(page, 'Paid $1,524.68 today: $1,434.99 subtotal.');
  // WebKit can resolve the right-edge click before the final punctuation.
  await page.keyboard.press('Meta+ArrowRight');
  await page.keyboard.type(' Done.');
  const output = await page.evaluate(() => (window as unknown as { __brainzNote: NoteHarness }).__brainzNote.render());
  expect(output).toBe(source.replace('subtotal.', 'subtotal. Done.'));
});

test('tables show without a database title', async ({ page }) => {
  await open(page);
  const source = '| Name | Value |\n| ---- | ----- |\n| a    | 1     |\n';
  expect(await roundTrip(page, source)).toBe(source);
  await expect(page.locator('affine-database')).toBeVisible();
  await expect(page.locator('affine-database-title')).toBeHidden();
});

test('checklists, headings and quotes render as blocks', async ({ page }) => {
  await open(page);
  await roundTrip(page, '# Heading\n\n- [ ] open task\n- [x] done task\n\n> quoted\n');
  await expect(page.locator('affine-list')).toHaveCount(2);
  await expect(page.locator('affine-paragraph').first()).toContainText('Heading');
  await expect(page.locator('doc-title')).toBeHidden();
});

test('opening a note never schedules a write', async ({ page }) => {
  test.skip(files.length === 0, 'corpus lives in the Brainz repo');
  await open(page);
  const touched: string[] = [];
  for (const name of ['21-email.md', '18-code.md', '20-mermaid.md', '24-table.md', '06-yaml.md', '13-tasks.md', '29-image.md'].filter(name => files.includes(name))) {
    await roundTrip(page, readFileSync(join(corpus, name), 'utf8'));
    await page.waitForTimeout(1200);
    if (await page.evaluate(() => (window as unknown as { __brainzNote: { state?: { touched: boolean } } }).__brainzNote.state?.touched)) touched.push(name);
  }
  expect(touched).toEqual([]);
});

type Sent = { type: string; markdown?: string; revision?: number; href?: string };
async function openWithIpc(page: Page, markdown: string) {
  await page.addInitScript(() => {
    const sent: unknown[] = [];
    (window as unknown as { __sent: unknown[] }).__sent = sent;
    (window as unknown as { ipc: { postMessage(message: string): void } }).ipc = { postMessage: message => { sent.push(JSON.parse(message)); } };
  });
  await page.goto('/note.html');
  await page.waitForFunction(() => (window as unknown as { __sent: { type: string }[] }).__sent.some(message => message.type === 'ready'));
  await page.evaluate(segments => (window as unknown as { brainzNote: { receive(message: unknown): void } }).brainzNote.receive({ type: 'load', path: '/brain/note.md', readOnly: false, segments }), splitMarkdown(markdown));
  await expect(page.locator('affine-paragraph').first()).toBeVisible();
  // Key handling is bound once the load finishes settling.
  await page.waitForFunction(() => Boolean((window as unknown as { __brainzNote: { state?: unknown } }).__brainzNote.state));
  await page.waitForTimeout(500);
}
const sent = (page: Page) => page.evaluate(() => (window as unknown as { __sent: Sent[] }).__sent);
const lastSave = async (page: Page) => (await sent(page)).filter(message => message.type === 'save').at(-1);

test('Copy path asks Brainz for the current file path and confirms only after copying', async ({ page }) => {
  await openWithIpc(page, 'A note\n');
  const button = page.getByRole('button', { name: 'Copy path', exact: true });
  await button.click();
  await expect.poll(async () => (await sent(page)).filter(message => message.type === 'copyPath').length).toBe(1);
  await expect(button).toHaveText('Copy path');
  await page.evaluate(() => window.brainzNote!.receive({ type: 'pathCopied' }));
  await expect(page.getByRole('button', { name: 'Copied', exact: true })).toBeVisible();
  await expect(button).toBeVisible();
  expect((await sent(page)).some(message => message.type === 'save')).toBe(false);
  await page.screenshot({ path: test.info().outputPath('note-toolbar.png') });
});

test('splitting a paragraph saves one new block between untouched neighbours', async ({ page }) => {
  const source = 'Alpha  keeps   spacing\n\nBeta\n\n* Gamma\n';
  await openWithIpc(page, source);
  await clickEnd(page, 'Beta');
  await page.keyboard.press('Enter');
  await page.keyboard.type('Inserted');
  await expect.poll(async () => (await lastSave(page))?.markdown).toBeTruthy();
  await page.waitForTimeout(600);
  expect((await lastSave(page))?.markdown).toBe('Alpha  keeps   spacing\n\nBeta\n\nInserted\n\n* Gamma\n');
  expect((await lastSave(page))?.revision).toBeGreaterThanOrEqual(1);
});

test('ticking a checklist item writes [x] for that line only', async ({ page }) => {
  const source = 'Tasks:\n\n- [ ] first\n- [ ] second\n';
  await openWithIpc(page, source);
  await page.locator('affine-list').first().locator('.affine-list-block__todo-prefix').click();
  await expect.poll(async () => (await lastSave(page))?.markdown).toBe('Tasks:\n\n- [x] first\n- [ ] second\n');
});

test('the Markdown button and links go to Brainz', async ({ page }) => {
  await openWithIpc(page, 'See [the plan](plans/plan.md) today.\n');
  await page.getByRole('button', { name: /Markdown/ }).click();
  await page.locator('affine-link a, a[href="plans/plan.md"]').first().click();
  await expect.poll(async () => (await sent(page)).map(message => message.type)).toEqual(expect.arrayContaining(['source', 'open']));
  expect((await sent(page)).find(message => message.type === 'open')?.href).toBe('plans/plan.md');
  expect(page.url()).toContain('/note.html');
});

const pixel = readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'fixtures/pixel.png'));

async function serveBrainImages(page: Page) {
  const requested: string[] = [];
  await page.route('**/brain-file?*', route => {
    const path = new URL(route.request().url()).searchParams.get('path') ?? '';
    requested.push(path);
    return path.endsWith('missing.png')
      ? route.fulfill({ status: 404, body: '' })
      : route.fulfill({ status: 200, contentType: 'image/png', body: pixel });
  });
  return requested;
}

test('images in the brain show as images and come back unchanged', async ({ page }) => {
  const requested = await serveBrainImages(page);
  await open(page);
  const source = '# Trip\n\n![The view|320](attachments/view.png)\n\n![](<photos/my shot.png>)\n\nInline ![tiny](a.png) stays text.\n\n![gone](missing.png)\n\n![web](https://example.com/a.png)\n';
  expect(await roundTrip(page, source)).toBe(source);
  await expect(page.locator('affine-image')).toHaveCount(2);
  expect(requested).toEqual(expect.arrayContaining(['attachments/view.png', 'photos/my shot.png', 'missing.png']));
  // Missing, inline and web images stay as Markdown text.
  await expect(page.locator('affine-code')).toHaveCount(3);
});

test('a new image is saved beside the note and written as Markdown', async ({ page }) => {
  await open(page);
  const source = '# Trip\n\nBefore.\n';
  expect(await roundTrip(page, source)).toBe(source);
  const output = await page.evaluate(async bytes => {
    const note = (window as unknown as { __brainzNote: NoteHarness & { state: { doc: any; noteId: string } } }).__brainzNote;
    const { doc, noteId } = note.state;
    const blob = new Blob([new Uint8Array(bytes)], { type: 'image/png' });
    await doc.blobSync.set('pasted', blob);
    doc.addBlock('affine:image', { sourceId: 'pasted', width: 200 }, noteId);
    return note.render();
  }, [...pixel]);
  expect(output).toBe(`${source}\n![|200](attachments/image-1.png)\n`);
});

test('opening a note with images never schedules a write', async ({ page }) => {
  await serveBrainImages(page);
  await open(page);
  await roundTrip(page, '# Trip\n\n![The view|320](attachments/view.png)\n\nAfter.\n');
  await expect(page.locator('affine-image')).toHaveCount(1);
  await page.waitForTimeout(1500);
  expect(await page.evaluate(() => (window as unknown as { __brainzNote: { state?: { touched: boolean } } }).__brainzNote.state?.touched)).toBe(false);
});

test('a table copies as rows and columns for spreadsheets', async ({ page }) => {
  await open(page);
  const source = '| Name | Amount |\n| ---- | ------ |\n| **Rent** | $1,200 |\n| Food | `$300` |\n';
  expect(await roundTrip(page, source)).toBe(source);
  await page.evaluate(() => {
    const captured = window as unknown as { copied?: { text: string; html: string } };
    document.addEventListener('copy', event => {
      captured.copied = { text: event.clipboardData?.getData('text/plain') ?? '', html: event.clipboardData?.getData('text/html') ?? '' };
    });
  });
  await page.locator('affine-database').hover();
  const chip = page.locator('.copy-chip');
  await expect(chip).toHaveText('Copy table');
  await chip.click();
  await expect(chip).toHaveText('Copied');
  const copied = await page.evaluate(() => (window as unknown as { copied?: { text: string; html: string } }).copied);
  expect(copied?.text).toBe('Name\tAmount\nRent\t$1,200\nFood\t$300');
  const cells = await page.evaluate(html => {
    const table = new DOMParser().parseFromString(html, 'text/html').querySelector('table')!;
    return { color: table.style.color, rows: [...table.rows].map(row => [...row.cells].map(cell => `${cell.localName}:${cell.innerHTML}`)) };
  }, copied?.html ?? '');
  expect(cells.color).toBe('rgb(0, 0, 0)');
  expect(cells.rows).toEqual([
    ['th:Name', 'th:Amount'],
    ['td:<b>Rent</b>', 'td:$1,200'],
    ['td:Food', 'td:<code>$300</code>'],
  ]);
});

test('an image offers Copy image', async ({ page }) => {
  await serveBrainImages(page);
  const posted: string[] = [];
  page.on('console', async message => {
    for (const argument of message.args()) {
      const value = await argument.jsonValue().catch(() => null) as { type?: string } | null;
      if (value?.type) posted.push(value.type);
    }
  });
  await open(page);
  await roundTrip(page, '# Trip\n\n![The view](attachments/view.png)\n');
  await page.locator('affine-image').hover();
  const chip = page.locator('.copy-chip');
  await expect(chip).toHaveText('Copy image');
  await chip.click();
  await expect(chip).toHaveText('Copied');
  await expect.poll(() => posted).toContain('copyImage');
});

type Receiver = { receive(message: unknown): void };

test('[[ links to another note with a Markdown link', async ({ page }) => {
  await open(page);
  const source = '# Plan\n\nTalk to\n';
  expect(await roundTrip(page, source)).toBe(source);
  await page.evaluate(() => (window as unknown as { __brainzNote: Receiver }).__brainzNote.receive({
    type: 'notes',
    current: 'work/plan.md',
    notes: [
      { path: 'work/plan.md', title: 'Plan' },
      { path: 'people/Sam Lee.md', title: 'Sam Lee' },
      { path: 'people/samantha.md', title: 'Samantha' },
      { path: 'work/budget.md', title: 'Budget' },
    ],
  }));
  await clickEnd(page, 'Talk to');
  await page.keyboard.type(' [[sam');
  const menu = page.locator('affine-linked-doc-popover');
  await expect(menu).toContainText('Sam Lee');
  await expect(menu).toContainText('Samantha');
  await expect(menu).not.toContainText('Budget');
  await page.keyboard.press('Enter');
  const output = await page.evaluate(() => (window as unknown as { __brainzNote: NoteHarness }).__brainzNote.render());
  expect(output).toBe('# Plan\n\nTalk to [Sam Lee](../people/Sam%20Lee.md) \n');
});

test('notes that link here are listed under the note', async ({ page }) => {
  const posted: { type?: string; href?: string }[] = [];
  page.on('console', async message => {
    for (const argument of message.args()) {
      const value = await argument.jsonValue().catch(() => null) as { type?: string; href?: string } | null;
      if (value?.type) posted.push(value);
    }
  });
  await open(page);
  await roundTrip(page, '# Sam Lee\n\nNotes.\n');
  await page.evaluate(() => {
    const note = (window as unknown as { __brainzNote: Receiver }).__brainzNote;
    note.receive({ type: 'notes', current: 'people/Sam Lee.md', notes: [] });
    note.receive({ type: 'backlinks', items: [{ path: 'work/plan.md', title: 'Plan', snippet: 'Talk to Sam Lee about the budget' }] });
  });
  const list = page.locator('.backlinks');
  await expect(list).toContainText('Mentioned in 1 note');
  await expect(list).toContainText('Talk to Sam Lee about the budget');
  await list.locator('.backlink').click();
  await expect.poll(() => posted.find(message => message.type === 'open')?.href).toBe('../work/plan.md');
  expect(await page.evaluate(() => (window as unknown as { __brainzNote: NoteHarness }).__brainzNote.render())).toBe('# Sam Lee\n\nNotes.\n');
});

test('selected text offers Claude actions that go to Brainz', async ({ page }) => {
  const posted: { type?: string; action?: string; text?: string }[] = [];
  page.on('console', async message => {
    for (const argument of message.args()) {
      const value = await argument.jsonValue().catch(() => null) as { type?: string } | null;
      if (value?.type) posted.push(value);
    }
  });
  await open(page);
  await roundTrip(page, '# Plan\n\nCall Sam about the budget on Friday.\n\nOther text.\n');
  const paragraph = page.getByText('Call Sam about the budget on Friday.', { exact: true });
  await paragraph.dblclick();
  await page.keyboard.press('Shift+End');
  await page.evaluate(() => {
    const target = [...document.querySelectorAll('[contenteditable="true"] *')].find(node => node.textContent === 'Call Sam about the budget on Friday.')!;
    const range = document.createRange(); range.selectNodeContents(target);
    const selection = window.getSelection()!; selection.removeAllRanges(); selection.addRange(range);
  });
  const chip = page.locator('.claude-chip');
  await expect(chip).toBeVisible();
  await chip.click();
  await page.locator('.claude-actions [data-action="todos"]').click();
  await expect.poll(() => posted.find(message => message.type === 'claude')).toEqual({ type: 'claude', action: 'todos', text: 'Call Sam about the budget on Friday.' });
  await expect(page.locator('.claude-menu')).toBeHidden();
});

test('an untitled note offers to take its heading as its file name', async ({ page }) => {
  const posted: { type?: string; heading?: string }[] = [];
  page.on('console', async message => {
    for (const argument of message.args()) {
      const value = await argument.jsonValue().catch(() => null) as { type?: string } | null;
      if (value?.type) posted.push(value);
    }
  });
  await open(page);
  await roundTrip(page, '# Untitled\n\nText.\n');
  await page.evaluate(() => (window as unknown as { __brainzNote: Receiver }).__brainzNote.receive({ type: 'notes', current: 'Untitled.md', notes: [] }));
  const button = page.locator('.rename-button');
  await expect(button).toBeHidden();
  await clickEnd(page, 'Untitled');
  await page.keyboard.press('Backspace'); await page.keyboard.press('Backspace');
  await page.keyboard.type('ed: Q4 plan');
  await expect(button).toHaveText('Rename file to “Untitled- Q4 plan.md”');
  await button.click();
  await expect.poll(() => posted.find(message => message.type === 'rename')?.heading).toBe('Untitled: Q4 plan');
  await page.evaluate(() => (window as unknown as { __brainzNote: Receiver }).__brainzNote.receive({ type: 'notes', current: 'Untitled- Q4 plan.md', notes: [] }));
  await expect(button).toBeHidden();
  // A note with a chosen file name never offers it.
  await roundTrip(page, '# Tommy\'s phone\n\nText.\n');
  await page.evaluate(() => (window as unknown as { __brainzNote: Receiver }).__brainzNote.receive({ type: 'notes', current: 'personal/phone.md', notes: [] }));
  await expect(button).toBeHidden();
});

test('Paper-style tables: tinted rows load, change and save as a comment', async ({ page }) => {
  await open(page);
  const source = '# Budget\n\n| Name | Amount |\n| ---- | ------ |\n| Rent | $1,200 |\n| Food | $300 |\n| Fun | $80 |\n<!-- brainz:rows 1=yellow -->\n\nAfter.\n';
  expect(await roundTrip(page, source)).toBe(source);
  const background = (name: string) => page.locator('data-view-table-row', { hasText: name }).evaluate(row => getComputedStyle(row).backgroundColor);
  expect(await background('Rent')).toBe('rgb(88, 74, 37)');
  await expect(page.locator('affine-database .database-header-bar')).toBeHidden();

  await page.locator('data-view-table-row', { hasText: 'Fun' }).hover();
  await page.locator('.row-dot').click();
  await page.locator('.row-palette [data-color="green"]').click();
  const render = () => page.evaluate(() => (window as unknown as { __brainzNote: NoteHarness }).__brainzNote.render());
  expect(await render()).toContain('<!-- brainz:rows 1=yellow 3=green -->');
  expect(await render()).toContain('\n\nAfter.\n');

  await page.locator('data-view-table-row', { hasText: 'Rent' }).hover();
  await page.locator('.row-dot').click();
  await page.locator('.row-palette [data-action="delete"]').click();
  const output = await render();
  expect(output).not.toContain('Rent');
  expect(output).toContain('<!-- brainz:rows 2=green -->');
});

test('native note segments keep row colors when a paragraph follows the table', async ({ page }) => {
  await open(page);
  const segments = [
    { id: 0, kind: 'table', text: '| Col | Text |\n| --- | --- |\n| One | Two |\n' },
    { id: 1, kind: 'html', text: '<!-- brainz:rows 1=yellow -->\n' },
    { id: 2, kind: 'gap', text: '\n' },
    { id: 3, kind: 'paragraph', text: 'After.\n' },
  ];
  await page.evaluate(segments => window.brainzNote!.receive({
    type: 'load', path: '/brain/table.md', readOnly: false, segments,
  }), segments);
  const row = page.locator('data-view-table-row', { hasText: 'One' });
  await expect(row).toHaveCSS('background-color', 'rgb(88, 74, 37)');
  const render = () => page.evaluate(() => (window.__brainzNote as NoteHarness).render());
  expect(await render()).toBe(segments.map(segment => segment.text).join(''));
  await row.hover();
  await page.locator('.row-dot').click();
  await page.locator('.row-palette [data-color="green"]').click();
  expect(await render()).toContain('<!-- brainz:rows 1=green -->\n\nAfter.\n');
});

test('copied tables keep their row tints', async ({ page }) => {
  await open(page);
  const copied = await page.evaluate(() => (window as unknown as { __brainzNote: { tableClipboard(markdown: string): { html: string } } }).__brainzNote.tableClipboard('| A | B |\n| - | - |\n| 1 | 2 |\n| 3 | 4 |\n<!-- brainz:rows 2=blue -->'));
  expect(copied.html).toContain('<td style="border:1px solid #d0d0d0;padding:4px 8px;text-align:left;vertical-align:top;background:#d5e3f5">3</td>');
  expect(copied.html).not.toContain('brainz:rows');
});
