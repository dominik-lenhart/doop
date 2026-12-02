import { beforeEach, describe, expect, it } from 'vitest'
import type { Page } from 'puppeteer-core'
import sharp from 'sharp'
import { findBrowserPath, renderFrame } from '../server/screenshot'
import { fixtureUrl, pagePerTest } from './browser'
import type { Frame } from '../shared/types'

interface CropHarness {
  seed: (frame: Frame) => void
  remote: (frame: Frame) => void
  select: (selector: string) => void
  selectFrame: () => void
  undo: () => Promise<void>
  redo: () => Promise<void>
}
type CropWindow = { elementPanelHarness: CropHarness }

/** A 200×100 (2:1 landscape) inline SVG image with distinct quadrants so naturalWidth/Height are deterministic. */
const PHOTO_2X1 =
  'data:image/svg+xml;charset=utf-8,' +
  encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" width="200" height="100" viewBox="0 0 200 100">' +
      '<rect x="0" y="0" width="100" height="100" fill="#ef4444"/>' +
      '<rect x="100" y="0" width="100" height="100" fill="#3b82f6"/>' +
      '</svg>',
  )

describe.skipIf(!findBrowserPath())('image focal point & crop mode', () => {
  const pages = pagePerTest()
  let page: Page
  let saved: Frame

  async function seed(html: string, opts: { width?: number; height?: number; select?: string } = {}) {
    saved = {
      id: 'f',
      canvasId: 'c',
      name: 'Screen',
      x: 40,
      y: 40,
      width: opts.width ?? 400,
      height: opts.height ?? 300,
      createdAt: 0,
      updatedAt: 0,
      updatedBy: 'Tester',
      html,
    }
    await page.evaluate((frame) => (window as unknown as CropWindow).elementPanelHarness.seed(frame), saved)
    const frame = (await (await page.waitForSelector('iframe'))!.contentFrame())!
    if (opts.select) {
      await frame.waitForSelector(opts.select)
      await page.evaluate((sel) => (window as unknown as CropWindow).elementPanelHarness.select(sel), opts.select)
    }
    return frame
  }

  beforeEach(async () => {
    page = await pages.open()
    page.setDefaultTimeout(5_000)
    await page.setViewport({ width: 1000, height: 800 })
    await page.setRequestInterception(true)
    page.on('request', async (request) => {
      if (new URL(request.url()).pathname === '/api/frames/f' && request.method() === 'PATCH') {
        saved = { ...saved, ...JSON.parse(request.postData()!) }
        await request.respond({ status: 200, contentType: 'application/json', body: JSON.stringify(saved) })
      } else await request.continue()
    })
    await page.goto(fixtureUrl('elementPanel.html'))
    await page.waitForFunction(() => 'elementPanelHarness' in window)
  }, 60_000)

  it('sets focal point on an <img> for Fill, Original size and Scale down, hides it on Fit/Stretch, and holds across resize', async () => {
    const frame = await seed(
      `<!doctype html><html><head></head><body style="margin:0"><img id="photo" src="${PHOTO_2X1}" style="width:120px;height:120px;object-fit:cover;display:block"></body></html>`,
      { select: '#photo' },
    )
    await page.waitForSelector('[aria-label="Image fill"]')
    await page.click('[aria-label="Image fill"]')
    await page.waitForSelector('[data-focal-point-picker]')

    // Drag focal point toward the left-top quadrant of the contained 2:1 preview
    const picker = await page.$eval('[data-focal-point-picker]', (el) => {
      const r = el.getBoundingClientRect()
      return { left: r.left, top: r.top, width: r.width, height: r.height }
    })
    // Wait until the preview image has loaded its natural size so letterboxing is exact
    await page.waitForFunction(() => {
      const img = document.querySelector<HTMLImageElement>('[data-focal-point-picker] img')
      return !!img && img.naturalWidth === 200 && img.naturalHeight === 100
    })
    const startX = picker.left + picker.width * 0.5
    const startY = picker.top + picker.height * 0.5
    const targetX = picker.left + picker.width * 0.2
    const targetY = picker.top + picker.height * 0.5
    await page.mouse.move(startX, startY)
    await page.mouse.down()
    await page.mouse.move(targetX, targetY, { steps: 4 })
    await page.mouse.up()

    await frame.waitForFunction(() => getComputedStyle(document.querySelector('#photo')!).objectPosition === '20% 50%')
    await expect.poll(() => saved.html).toContain('object-position: 20% 50%')

    // Resizing the box keeps the percentage focal point intact
    await page.click('input[aria-label="Width"]', { count: 3 })
    await page.keyboard.type('160')
    await page.keyboard.press('Enter')
    await frame.waitForFunction(() => getComputedStyle(document.querySelector('#photo')!).width === '160px')
    expect(await frame.$eval('#photo', (el) => getComputedStyle(el).objectPosition)).toBe('20% 50%')

    // Re-open the Image popover (clicking Width dismissed it) and verify focal point visibility per sizing mode
    await page.click('[aria-label="Image fill"]')
    await page.waitForSelector('[aria-label="Image sizing"]')
    await page.select('[aria-label="Image sizing"]', 'contain')
    await page.waitForSelector('[data-focal-point-picker]', { hidden: true })
    await page.select('[aria-label="Image sizing"]', 'fill')
    expect(await page.$('[data-focal-point-picker]')).toBeNull()
    await page.select('[aria-label="Image sizing"]', 'none')
    await page.waitForSelector('[data-focal-point-picker]')
    await page.select('[aria-label="Image sizing"]', 'scale-down')
    await page.waitForSelector('[data-focal-point-picker]')
  }, 20_000)

  it('sets focal point on a background-image layer as percentages and undoes cleanly', async () => {
    const frame = await seed(
      `<!doctype html><html><head></head><body style="margin:0"><div id="hero" style="width:160px;height:160px;background-image:url('${PHOTO_2X1}');background-size:cover;background-position:50% 50%;background-repeat:no-repeat"></div></body></html>`,
      { select: '#hero' },
    )
    await page.waitForSelector('[aria-label="Image fill"]')
    await page.click('[aria-label="Image fill"]')
    await page.waitForSelector('[data-focal-point-picker]')
    await page.waitForFunction(() => {
      const img = document.querySelector<HTMLImageElement>('[data-focal-point-picker] img')
      return !!img && img.naturalWidth === 200
    })

    const picker = await page.$eval('[data-focal-point-picker]', (el) => {
      const r = el.getBoundingClientRect()
      return { left: r.left, top: r.top, width: r.width, height: r.height }
    })
    await page.mouse.click(picker.left + picker.width * 0.8, picker.top + picker.height * 0.5)

    await frame.waitForFunction(
      () => getComputedStyle(document.querySelector('#hero')!).backgroundPosition === '80% 50%',
    )
    await expect.poll(() => saved.html).toContain('background-position: 80% 50%')

    await page.evaluate(() => (window as unknown as CropWindow).elementPanelHarness.undo())
    await frame.waitForFunction(
      () => getComputedStyle(document.querySelector('#hero')!).backgroundPosition === '50% 50%',
    )
  }, 20_000)

  it('opens crop mode on double-click for an <img>, pans & zooms, applies as one undo step, cancels on Esc, and survives reload', async () => {
    const html = `<!doctype html><html><head></head><body style="margin:0"><img id="photo" src="${PHOTO_2X1}" style="width:160px;height:120px;object-fit:cover;object-position:50% 50%;display:block"></body></html>`
    const frame = await seed(html, { select: '#photo' })

    // Select the frame first so double-clicking enters element edit
    await page.evaluate(() => (window as unknown as CropWindow).elementPanelHarness.selectFrame())
    // Double-click the image on the frame surface (frame is at 40,40; image is 0..160, 0..120)
    await page.mouse.click(100, 100, { count: 2 })
    await page.waitForSelector('[data-crop-editor]')
    await page.waitForSelector('[data-crop-faded]')

    // Pan the image, then press Escape -> must cancel with zero HTML change
    const beforeEsc = saved.html
    await page.mouse.move(100, 100)
    await page.mouse.down()
    await page.mouse.move(130, 100, { steps: 3 })
    await page.mouse.up()
    await page.keyboard.press('Escape')
    await page.waitForSelector('[data-crop-editor]', { hidden: true })
    expect(saved.html).toBe(beforeEsc)

    // Re-enter crop mode via double-click, zoom SE corner outward AND pan, then press Enter
    await page.mouse.click(100, 100, { count: 2 })
    await page.waitForSelector('[data-crop-editor]')
    const handle = await page.$eval('[data-crop-image-handle="se"]', (el) => {
      const r = el.getBoundingClientRect()
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 }
    })
    await page.mouse.move(handle.x, handle.y)
    await page.mouse.down()
    await page.mouse.move(handle.x + 80, handle.y + 40, { steps: 4 })
    await page.mouse.up()
    // Pan inside the zoomed image too
    await page.mouse.move(100, 100)
    await page.mouse.down()
    await page.mouse.move(120, 110, { steps: 3 })
    await page.mouse.up()

    await page.keyboard.press('Enter')
    await page.waitForSelector('[data-crop-editor]', { hidden: true })
    await expect.poll(() => saved.html).toContain('object-view-box: inset(')
    expect(saved.html).not.toContain('data-v-crop-hidden')
    const croppedHtml = saved.html

    // One single undo step reverts BOTH zoom and pan back to the original CSS
    await page.evaluate(() => (window as unknown as CropWindow).elementPanelHarness.undo())
    await frame.waitForFunction(() => {
      const el = document.querySelector<HTMLElement>('#photo')!
      return !el.style.getPropertyValue('object-view-box') && getComputedStyle(el).objectPosition === '50% 50%'
    })

    // Reload the page from scratch with the cropped HTML and verify the crop survives reload
    await page.reload()
    await page.waitForFunction(() => 'elementPanelHarness' in window)
    const reloaded = await seed(croppedHtml, { select: '#photo' })
    await reloaded.waitForFunction(() =>
      getComputedStyle(document.querySelector('#photo')!).getPropertyValue('object-view-box').startsWith('inset('),
    )

    // Verify the cropped HTML exports cleanly via server renderFrame (red left half cropped vs full image)
    const png = await renderFrame({ ...saved, html: croppedHtml })
    const { data, info } = await sharp(png).raw().toBuffer({ resolveWithObject: true })
    expect(info.width).toBe(400)
    expect(info.height).toBe(300)
    // Sample inside the 160x120 photo (pixel at x=20, y=60): should be a painted photo pixel (red or blue), not blank white
    const idx = (60 * info.width + 20) * info.channels
    const r = data[idx]!
    const g = data[idx + 1]!
    const b = data[idx + 2]!
    expect(Math.max(r, b) - g).toBeGreaterThan(80)
  }, 25_000)

  it('opens crop mode from the Image popover Crop button on a background-image and applies on click outside', async () => {
    const frame = await seed(
      `<!doctype html><html><head></head><body style="margin:0"><div id="hero" style="width:160px;height:120px;background-image:url('${PHOTO_2X1}');background-size:cover;background-position:50% 50%;background-repeat:no-repeat"></div></body></html>`,
      { select: '#hero' },
    )
    await page.waitForSelector('[aria-label="Image fill"]')
    await page.click('[aria-label="Image fill"]')
    await page.waitForSelector('[aria-label="Crop"]')
    await page.click('[aria-label="Crop"]')
    await page.waitForSelector('[data-crop-editor]')

    // Zoom SE corner outward so background-size switches to % auto, then click outside to apply
    const handle = await page.$eval('[data-crop-image-handle="se"]', (el) => {
      const r = el.getBoundingClientRect()
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 }
    })
    await page.mouse.move(handle.x, handle.y)
    await page.mouse.down()
    await page.mouse.move(handle.x + 60, handle.y + 30, { steps: 4 })
    await page.mouse.up()

    // Click outside the crop editor to apply
    await page.mouse.click(10, 10)
    await page.waitForSelector('[data-crop-editor]', { hidden: true })
    await expect.poll(() => saved.html).toMatch(/background-size:\s*[\d.]+%/)
    expect(saved.html).not.toContain('data-v-crop-bg-hidden')

    // Single undo step restores background-size: cover
    await page.evaluate(() => (window as unknown as CropWindow).elementPanelHarness.undo())
    await frame.waitForFunction(() => getComputedStyle(document.querySelector('#hero')!).backgroundSize === 'cover')
  }, 20_000)

  it('crops a standalone pasted image shell in crop mode as one undo step', async () => {
    const shellHtml =
      '<!doctype html>\n<html style="width:100%;height:100%;margin:0;"><head></head>' +
      '<body style="width:100%;height:100%;margin:0;" data-doop-canvas-element="true">' +
      `<img data-doop-drawing="image" src="${PHOTO_2X1}" alt="shot" style="position:absolute;left:0;top:0;width:100%;height:100%;box-sizing:border-box;margin:0;display:block;object-fit:contain;"></body></html>`
    await seed(shellHtml, { width: 200, height: 100 })
    await page.evaluate(() => (window as unknown as CropWindow).elementPanelHarness.selectFrame())

    // Double-click the standalone image shell (at 40,40 size 200x100)
    await page.mouse.click(140, 90, { count: 2 })
    await page.waitForSelector('[data-crop-editor]')
    await page.waitForSelector('[data-crop-box-handle="e"]')

    // Drag the SE corner crop bracket inward by 50x20 -> shrinks both width and height in one step
    const corner = await page.$eval('[data-crop-box-handle="se"]', (el) => {
      const r = el.getBoundingClientRect()
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 }
    })
    await page.mouse.move(corner.x, corner.y)
    await page.mouse.down()
    await page.mouse.move(corner.x - 50, corner.y - 20, { steps: 4 })
    await page.mouse.up()

    await page.keyboard.press('Enter')
    await page.waitForSelector('[data-crop-editor]', { hidden: true })
    await expect.poll(() => saved.width).toBe(150)
    expect(saved.height).toBe(80)
    expect(saved.html).toContain('overflow: hidden')

    // One undo step restores the original width, height & HTML
    await page.evaluate(() => (window as unknown as CropWindow).elementPanelHarness.undo())
    await expect.poll(() => saved.width).toBe(200)
    expect(saved.height).toBe(100)
  }, 20_000)

  it('aligns crop box to content-box on padded/bordered <img> and allows clicking bottom-right focal point unobstructed', async () => {
    const frame = await seed(
      `<!doctype html><html><head></head><body style="margin:0"><img id="photo" src="${PHOTO_2X1}" style="width:160px;height:120px;box-sizing:border-box;border:6px solid #000;padding:10px;object-fit:cover;display:block"></body></html>`,
      { select: '#photo' },
    )
    await page.waitForSelector('[aria-label="Image fill"]')
    await page.click('[aria-label="Image fill"]')
    await page.waitForSelector('[data-focal-point-picker]')
    await page.waitForFunction(() => {
      const img = document.querySelector<HTMLImageElement>('[data-focal-point-picker] img')
      return !!img && img.naturalWidth === 200
    })
    // Click near bottom-right corner of the preview — Upload button is below the preview and must not block it
    const picker = await page.$eval('[data-focal-point-picker]', (el) => {
      const r = el.getBoundingClientRect()
      return { left: r.left, top: r.top, width: r.width, height: r.height }
    })
    await page.mouse.click(picker.left + picker.width * 0.92, picker.top + picker.height * 0.92)
    await frame.waitForFunction(() => {
      const [x, y] = getComputedStyle(document.querySelector('#photo')!)
        .objectPosition.split(' ')
        .map((s) => parseFloat(s))
      return (x ?? 0) >= 85 && (y ?? 0) >= 85
    })

    // Enter crop mode via Crop button and verify crop box matches the content-box (160 - 32 = 128, 120 - 32 = 88)
    await page.click('[aria-label="Crop"]')
    await page.waitForSelector('[data-crop-box]')
    const cropBox = await page.$eval('[data-crop-box]', (el) => {
      const r = el.getBoundingClientRect()
      return { width: Math.round(r.width), height: Math.round(r.height) }
    })
    expect(cropBox).toEqual({ width: 128, height: 88 })
    await page.keyboard.press('Escape')
    await page.waitForSelector('[data-crop-editor]', { hidden: true })
  }, 20_000)

  it('keeps double-clicking text inside a background-image container in text-edit mode', async () => {
    const html = `<!doctype html><html><head></head><body style="margin:0"><section id="hero" style="width:240px;height:140px;background-image:url('${PHOTO_2X1}');background-size:cover;padding:16px"><h1 id="title" style="margin:0;font-size:24px">Hello World</h1></section></body></html>`
    const frame = await seed(html, { select: '#hero' })
    await page.evaluate(() => (window as unknown as CropWindow).elementPanelHarness.selectFrame())

    const h1Rect = await frame.$eval('#title', (el) => {
      const r = el.getBoundingClientRect()
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 }
    })
    // Frame is at (40, 40)
    await page.mouse.click(40 + h1Rect.x, 40 + h1Rect.y, { count: 2 })
    await frame.waitForFunction(() => document.querySelector('#title')?.getAttribute('contenteditable') === 'true')
    expect(await page.$('[data-crop-editor]')).toBeNull()
  }, 20_000)

  it('ignores Cmd/Ctrl+0 on focal picker, hides inline !important backgrounds during crop, and closes crop on remote edit', async () => {
    const html = `<!doctype html><html><head></head><body style="margin:0"><div id="hero" style="width:160px;height:120px;background-image:url('${PHOTO_2X1}') !important;background-size:cover;background-position:25% 75%;background-repeat:no-repeat"></div></body></html>`
    const frame = await seed(html, { select: '#hero' })

    // Focus focal picker and press Ctrl+0 and Meta+0 -> focal point must NOT reset to 50% 50%
    await page.waitForSelector('[aria-label="Image fill"]')
    await page.click('[aria-label="Image fill"]')
    await page.waitForSelector('[data-focal-point-picker]')
    await page.focus('[data-focal-point-picker]')
    await page.keyboard.down('Control')
    await page.keyboard.press('0')
    await page.keyboard.up('Control')
    await page.keyboard.down('Meta')
    await page.keyboard.press('0')
    await page.keyboard.up('Meta')
    expect(await frame.$eval('#hero', (el) => getComputedStyle(el).backgroundPosition)).toBe('25% 75%')

    // Open crop mode on inline !important background -> live background must be hidden while cropping
    await page.click('[aria-label="Crop"]')
    await page.waitForSelector('[data-crop-editor]')
    await frame.waitForFunction(() => getComputedStyle(document.querySelector('#hero')!).backgroundImage === 'none')

    // Remote change while crop mode is open -> crop editor closes and restores/keeps remote HTML untouched
    const remoteFrame = {
      ...saved,
      html: saved.html.replace('width:160px', 'width:180px'),
      updatedAt: saved.updatedAt + 1,
    }
    await page.evaluate((next) => (window as unknown as CropWindow).elementPanelHarness.remote(next), remoteFrame)
    await page.waitForSelector('[data-crop-editor]', { hidden: true })
    await frame.waitForFunction(() =>
      getComputedStyle(document.querySelector('#hero')!).backgroundImage.startsWith('url('),
    )
  }, 20_000)
})
