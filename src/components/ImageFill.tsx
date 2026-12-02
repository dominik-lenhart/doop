import {
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from 'react'
import type { Frame } from '../../shared/types'
import { PRO_UPLOAD_BYTES } from '../../shared/billing'
import { api, errorMessage } from '../lib/api'
import { replaceElementImage, type ElementInfo, type StylePatch } from '../lib/frameBridge'
import {
  clampFocalPoint,
  containedRect,
  formatFocalPoint,
  parseObjectViewBox,
  parsePosition,
  supportsFocalPoint,
  type FocalPoint,
  type Size,
} from '../lib/imageCrop'
import { isLayerLocked } from '../lib/layerEdits'
import { useStore } from '../lib/store'
import { Button } from './ui/button'
import { ArrowRightIcon, CropIcon, UploadIcon, XIcon } from './ui/icons'
import { Input } from './ui/input'
import { Popover, PopoverClose, PopoverContent, PopoverTrigger } from './ui/popover'
import { Pressable } from './ui/pressable'
import { PropertyRow, PropertyScrubContext, SelectField } from './ui/property-field'
import { useT, type PlainMessageKey, type Translate } from '../lib/i18n'
import { cn } from '../lib/utils'

type ImageInfo = NonNullable<ElementInfo['image']>

const SIZES: { value: string; label: PlainMessageKey }[] = [
  { value: 'cover', label: 'inspector.imageSizeFill' },
  { value: 'contain', label: 'inspector.imageSizeFit' },
  { value: 'fill', label: 'inspector.imageSizeStretch' },
  { value: 'none', label: 'inspector.imageSizeOriginal' },
]

function sizeMode(image: ImageInfo) {
  if (image.kind === 'img') return parseObjectViewBox(image.viewBox) ? 'custom' : image.size
  if (image.repeat !== 'no-repeat') return 'tile'
  if (image.size === '100% 100%') return 'fill'
  if (image.size === 'auto' || image.size === 'auto auto') return 'none'
  if (image.size === 'cover' || image.size === 'contain') return image.size
  return 'custom'
}

/** Verify pasted URLs before replacing the current, working image. */
async function checkImageUrl(value: string, t: Translate): Promise<string> {
  let url: URL
  try {
    url = new URL(value, location.origin)
  } catch {
    throw new Error(t('inspector.imageUrlInvalid'))
  }
  if (!['https:', 'http:'].includes(url.protocol) && !/^data:image\//i.test(url.href)) {
    throw new Error(t('inspector.imageUrlProtocol'))
  }
  await new Promise<void>((resolve, reject) => {
    const preview = new Image()
    const finish = (error?: Error) => {
      window.clearTimeout(timer)
      preview.onload = null
      preview.onerror = null
      if (error) reject(error)
      else resolve()
    }
    const timer = window.setTimeout(() => finish(new Error(t('inspector.imageUrlTimeout'))), 10000)
    preview.onload = () => finish()
    preview.onerror = () => finish(new Error(t('inspector.imageUrlLoadFailed')))
    preview.src = url.href
  })
  return url.href
}

export function ImageFill({
  frame,
  selector,
  image,
  apply,
}: {
  frame: Frame
  selector: string
  image: ImageInfo
  apply: (styles: StylePatch) => void
}) {
  const t = useT()
  const scrub = useContext(PropertyScrubContext)
  const [open, setOpen] = useState(false)
  const locked = isLayerLocked(frame, selector)
  const mode = sizeMode(image)
  const canSetFocal = supportsFocalPoint(mode) && !!image.src && !locked
  const focal = clampFocalPoint(parsePosition(image.position))
  const sizes = [
    ...SIZES,
    image.kind === 'img'
      ? { value: 'scale-down', label: 'inspector.imageSizeScaleDown' as const }
      : { value: 'tile', label: 'inspector.imageSizeTile' as const },
    ...(mode === 'custom' ? [{ value: 'custom', label: 'inspector.imageSizeCustom' as const }] : []),
  ].map(({ value, label }) => ({ value, label: t(label) }))

  async function replace(resolve: () => Promise<string>) {
    const original = useStore.getState().canvas?.frames.find((f) => f.id === frame.id)
    if (!original || isLayerLocked(original, selector)) return
    const url = await resolve()
    const current = useStore.getState().canvas?.frames.find((f) => f.id === frame.id)
    // A path selector can point to a different layer after a remote edit.
    if (!current || current.html !== original.html || isLayerLocked(current, selector)) {
      throw new Error(t('inspector.imageDesignChanged'))
    }
    if (!(await replaceElementImage(frame.id, selector, image, url))) {
      throw new Error(t('inspector.imageNotEditable'))
    }
  }

  function applyFocal(point: FocalPoint) {
    if (locked) return
    const value = formatFocalPoint(point)
    apply(image.kind === 'img' ? { 'object-position': value } : { 'background-position': value })
  }

  function setSize(value: string) {
    if (value === 'custom' || locked) return
    if (image.kind === 'img') {
      apply({ 'object-fit': value, ...(image.viewBox ? { 'object-view-box': null } : {}) })
    } else {
      const keepPosition =
        mode !== 'custom' && supportsFocalPoint(value) && supportsFocalPoint(mode) && Boolean(image.position)
      apply({
        'background-size': value === 'fill' ? '100% 100%' : value === 'none' || value === 'tile' ? 'auto' : value,
        'background-repeat': value === 'tile' ? 'repeat' : 'no-repeat',
        ...(keepPosition ? {} : { 'background-position': 'center' }),
      })
    }
  }

  const offCenter = focal.x !== 50 || focal.y !== 50

  return (
    <div className="mb-1.5">
      <ImagePicker
        canvasId={frame.canvasId}
        src={image.src}
        disabled={locked}
        open={open}
        onOpenChange={setOpen}
        onPick={replace}
        focalPoint={
          canSetFocal
            ? {
                value: focal,
                onStart: scrub?.onStart,
                onChange: applyFocal,
                onEnd: scrub?.onEnd,
                onCrop: () => {
                  setOpen(false)
                  useStore.getState().requestImageCrop(frame.id, selector)
                },
              }
            : undefined
        }
      >
        <PropertyRow label={t('inspector.sizing')}>
          <SelectField label={t('inspector.imageSizing')} value={mode} options={sizes} onChange={setSize} />
        </PropertyRow>
        {canSetFocal && (
          <PropertyRow label={t('inspector.focalPoint')}>
            <div className="flex h-[26px] min-w-0 flex-1 items-center justify-between rounded-row bg-sub px-2 font-mono text-caption text-ink-soft tabular-nums">
              <span data-focal-point-readout="">{formatFocalPoint(focal)}</span>
              {offCenter && (
                <Pressable
                  layout="inline"
                  focus="ring"
                  className="font-sans text-caption font-medium text-brand"
                  aria-label={t('inspector.resetFocalPoint')}
                  onClick={() => applyFocal({ x: 50, y: 50 })}
                >
                  {t('stage.cropReset')}
                </Pressable>
              )}
            </div>
          </PropertyRow>
        )}
        {image.src && !locked && !canSetFocal && (
          <Button
            variant="bare"
            className="mt-2 h-7 w-full justify-center gap-1.5 rounded-row bg-sub text-label font-normal text-ink hover:bg-paper-deep"
            aria-label={t('inspector.cropImage')}
            onClick={() => {
              setOpen(false)
              useStore.getState().requestImageCrop(frame.id, selector)
            }}
          >
            <CropIcon size="rail" />
            {t('inspector.cropImage')}
          </Button>
        )}
      </ImagePicker>
    </div>
  )
}

interface FocalPointControl {
  value: FocalPoint
  onStart?: () => void
  onChange: (point: FocalPoint) => void
  onEnd?: (cancel: boolean) => void
  onCrop?: () => void
}

const CHECKERBOARD_STYLE = {
  backgroundImage: 'conic-gradient(var(--sub) 25%, var(--surface) 0 50%, var(--sub) 0 75%, var(--surface) 0)',
  backgroundSize: '16px 16px',
}

/** Interactive preview for choosing the focal point on an image (`object-position` / `background-position`). */
function FocalPointPreview({
  src,
  busy,
  disabled,
  focalPoint,
  onUploadClick,
}: {
  src: string
  busy: 'upload' | 'url' | null
  disabled: boolean
  focalPoint: FocalPointControl
  onUploadClick: () => void
}) {
  const t = useT()
  const boxRef = useRef<HTMLDivElement>(null)
  const cleanupRef = useRef<(() => void) | null>(null)
  const [natural, setNatural] = useState<Size | null>(null)
  const [boxSize, setBoxSize] = useState<Size | null>(null)
  const [dragging, setDragging] = useState<FocalPoint | null>(null)
  const [seenSrc, setSeenSrc] = useState(src)
  if (seenSrc !== src) {
    setSeenSrc(src)
    setNatural(null)
  }

  useLayoutEffect(() => {
    const el = boxRef.current
    if (!el) return
    const measure = () => setBoxSize({ width: el.clientWidth, height: el.clientHeight })
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(measure)
    observer.observe(el)
    return () => observer.disconnect()
  }, [])

  useEffect(() => () => cleanupRef.current?.(), [])

  const point = dragging ?? focalPoint.value
  const imgRect = boxSize ? containedRect(boxSize, natural) : null

  function pointFromClient(clientX: number, clientY: number): FocalPoint {
    const el = boxRef.current
    if (!el) return focalPoint.value
    const rect = el.getBoundingClientRect()
    const drawn = containedRect({ width: rect.width, height: rect.height }, natural)
    const x = drawn.width > 0 ? ((clientX - rect.left - drawn.x) / drawn.width) * 100 : 50
    const y = drawn.height > 0 ? ((clientY - rect.top - drawn.y) / drawn.height) * 100 : 50
    return clampFocalPoint({ x, y })
  }

  function onPointerDown(event: ReactPointerEvent<HTMLDivElement>) {
    if (event.button !== 0 || disabled || !!busy) return
    event.preventDefault()
    cleanupRef.current?.()
    const target = event.currentTarget
    const pointerId = event.pointerId
    if (target.setPointerCapture) target.setPointerCapture(pointerId)
    focalPoint.onStart?.()
    const first = pointFromClient(event.clientX, event.clientY)
    setDragging(first)
    focalPoint.onChange(first)

    const finish = (cancel: boolean) => {
      cleanupRef.current = null
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      window.removeEventListener('pointercancel', onCancel)
      window.removeEventListener('keydown', onKey, true)
      if (target.hasPointerCapture?.(pointerId)) target.releasePointerCapture(pointerId)
      setDragging(null)
      focalPoint.onEnd?.(cancel)
    }
    const onMove = (ev: PointerEvent) => {
      if (ev.pointerId !== pointerId) return
      const next = pointFromClient(ev.clientX, ev.clientY)
      setDragging(next)
      focalPoint.onChange(next)
    }
    const onUp = (ev: PointerEvent) => {
      if (ev.pointerId !== pointerId) return
      const next = pointFromClient(ev.clientX, ev.clientY)
      focalPoint.onChange(next)
      finish(false)
    }
    const onCancel = (ev: PointerEvent) => {
      if (ev.pointerId === pointerId) finish(true)
    }
    const onKey = (ev: KeyboardEvent) => {
      if (ev.key !== 'Escape') return
      ev.preventDefault()
      ev.stopImmediatePropagation()
      finish(true)
    }
    cleanupRef.current = () => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      window.removeEventListener('pointercancel', onCancel)
      window.removeEventListener('keydown', onKey, true)
      if (target.hasPointerCapture?.(pointerId)) target.releasePointerCapture(pointerId)
      setDragging(null)
      focalPoint.onEnd?.(true)
    }
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
    window.addEventListener('pointercancel', onCancel)
    window.addEventListener('keydown', onKey, true)
  }

  function onKeyDown(event: ReactKeyboardEvent<HTMLDivElement>) {
    if (disabled || !!busy || event.metaKey || event.ctrlKey || event.altKey) return
    const step = event.shiftKey ? 1 : 5
    if (event.key === 'ArrowLeft') {
      event.preventDefault()
      focalPoint.onChange(clampFocalPoint({ x: focalPoint.value.x - step, y: focalPoint.value.y }))
    } else if (event.key === 'ArrowRight') {
      event.preventDefault()
      focalPoint.onChange(clampFocalPoint({ x: focalPoint.value.x + step, y: focalPoint.value.y }))
    } else if (event.key === 'ArrowUp') {
      event.preventDefault()
      focalPoint.onChange(clampFocalPoint({ x: focalPoint.value.x, y: focalPoint.value.y - step }))
    } else if (event.key === 'ArrowDown') {
      event.preventDefault()
      focalPoint.onChange(clampFocalPoint({ x: focalPoint.value.x, y: focalPoint.value.y + step }))
    } else if (event.key === 'Home' || event.key === '0') {
      event.preventDefault()
      focalPoint.onChange({ x: 50, y: 50 })
    }
  }

  const markerStyle = imgRect
    ? { left: imgRect.x + (point.x / 100) * imgRect.width, top: imgRect.y + (point.y / 100) * imgRect.height }
    : { left: `${point.x}%`, top: `${point.y}%` }

  return (
    <div className="space-y-2">
      <div
        ref={boxRef}
        data-focal-point-picker=""
        tabIndex={disabled ? -1 : 0}
        aria-label={t('inspector.focalPoint')}
        title={t('inspector.focalPointHint')}
        className="relative flex h-44 w-full cursor-crosshair touch-none select-none overflow-hidden rounded-control bg-sub focus-visible:outline-2 focus-visible:outline-brand"
        style={CHECKERBOARD_STYLE}
        onPointerDown={onPointerDown}
        onDoubleClick={() => {
          if (!disabled && !busy) focalPoint.onChange({ x: 50, y: 50 })
        }}
        onKeyDown={onKeyDown}
      >
        <img
          src={src}
          alt={t('inspector.currentImage')}
          draggable={false}
          className="pointer-events-none size-full object-contain"
          onLoad={(event) => {
            const el = event.currentTarget
            if (el.naturalWidth > 0 && el.naturalHeight > 0) {
              setNatural({ width: el.naturalWidth, height: el.naturalHeight })
            }
          }}
        />
        <span
          data-focal-point-marker=""
          className="pointer-events-none absolute size-4 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-white bg-brand shadow-pop"
          style={markerStyle}
        />
      </div>
      <div className="flex gap-1.5">
        <Button
          variant="bare"
          className="h-7 min-w-0 flex-1 justify-center rounded-row bg-sub px-2 text-label font-normal text-ink hover:bg-paper-deep"
          aria-label={t('inspector.uploadImage')}
          aria-busy={!!busy || undefined}
          disabled={!!busy || disabled}
          onClick={onUploadClick}
        >
          <span className="flex items-center gap-1.5 opacity-100">
            <UploadIcon size="rail" />
            {busy === 'upload'
              ? t('inspector.uploading')
              : busy === 'url'
                ? t('inspector.loading')
                : t('inspector.uploadImage')}
          </span>
        </Button>
        {focalPoint.onCrop && (
          <Button
            variant="bare"
            className="h-7 flex-none justify-center gap-1.5 rounded-row bg-sub px-2.5 text-label font-normal text-ink hover:bg-paper-deep"
            aria-label={t('inspector.cropImage')}
            disabled={!!busy || disabled}
            onClick={focalPoint.onCrop}
          >
            <CropIcon size="rail" />
            {t('inspector.cropImage')}
          </Button>
        )}
      </div>
    </div>
  )
}

/** The image popover: a URL field, a preview that uploads on click (or sets the focal point when
 *  `focalPoint` is passed), and the caller's own settings under it. `onPick` gets a resolver that
 *  uploads or checks the source, so the caller can note what the design looked like before the slow
 *  part starts; whatever it throws is shown. */
export function ImagePicker({
  canvasId,
  src,
  label,
  disabled = false,
  className,
  open: controlledOpen,
  onOpenChange,
  focalPoint,
  onPick,
  onClear,
  children,
}: {
  canvasId: string
  src: string
  /** the popover's title and the trigger's name, "Image" by default */
  label?: string
  disabled?: boolean
  className?: string
  open?: boolean
  onOpenChange?: (open: boolean) => void
  focalPoint?: FocalPointControl
  onPick: (resolve: () => Promise<string>) => Promise<void>
  /** offers Remove image while there is one */
  onClear?: () => void
  children?: ReactNode
}) {
  const t = useT()
  const title = label ?? t('inspector.image')
  const input = useRef<HTMLInputElement>(null)
  const urlId = useId()
  const [uncontrolledOpen, setUncontrolledOpen] = useState(false)
  const open = controlledOpen ?? uncontrolledOpen
  const setOpen = onOpenChange ?? setUncontrolledOpen
  const [busy, setBusy] = useState<'upload' | 'url' | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [draft, setDraft] = useState(src)
  const [seen, setSeen] = useState(src)
  if (seen !== src) {
    setSeen(src)
    setDraft(src)
  }

  async function pick(source: File | string) {
    if (busy || disabled) return
    setError(null)
    if (typeof source !== 'string' && source.size > PRO_UPLOAD_BYTES) {
      setError(t('inspector.imageTooLarge'))
      return
    }
    setBusy(typeof source === 'string' ? 'url' : 'upload')
    try {
      let url = ''
      await onPick(async () => {
        url =
          typeof source === 'string' ? await checkImageUrl(source, t) : (await api.uploadAsset(canvasId, source)).url
        return url
      })
      if (url) setDraft(url)
    } catch (err) {
      const message = errorMessage(err, err instanceof Error ? err.message : t('inspector.imageReplaceFailed'))
      setError(message)
      useStore.getState().pushNotice(message)
    } finally {
      setBusy(null)
    }
  }

  return (
    <>
      <Input
        ref={input}
        type="file"
        accept="image/png,image/jpeg,image/webp,image/gif,image/svg+xml"
        aria-label={t('inspector.chooseReplacementImage')}
        className="hidden"
        onChange={(event) => {
          const file = event.currentTarget.files?.[0]
          event.currentTarget.value = ''
          if (file) void pick(file)
        }}
      />
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger asChild>
          <Button
            variant="bare"
            className={cn(
              'h-8 w-full justify-start gap-2 rounded-row bg-sub px-1.5 text-label font-normal text-ink hover:bg-paper-deep data-[state=open]:bg-paper-deep',
              className,
            )}
            aria-label={label ?? t('inspector.imageFill')}
            title={t('inspector.editImageFill')}
            disabled={disabled}
          >
            <span className="size-5 flex-none overflow-hidden rounded-tag bg-surface">
              {src && <img src={src} alt="" className="size-full object-cover" />}
            </span>
            <span className="truncate">{t('inspector.image')}</span>
          </Button>
        </PopoverTrigger>
        <PopoverContent
          side="left"
          align="end"
          sideOffset={24}
          aria-label={t('inspector.imageFillSettings')}
          onEscapeKeyDown={(event) => event.stopPropagation()}
        >
          <div className="flex h-10 items-center justify-between border-b border-line-soft px-3">
            <span className="truncate text-body font-medium">{title}</span>
            <PopoverClose asChild>
              <Button
                variant="bare"
                size="icon-sm"
                className="size-6 text-ink-faint"
                aria-label={t('inspector.closeImageSettings')}
              >
                <XIcon size="rail" />
              </Button>
            </PopoverClose>
          </div>
          <div className="space-y-3 p-3">
            <form
              onSubmit={(event) => {
                event.preventDefault()
                if (draft.trim() && draft.trim() !== src) void pick(draft.trim())
              }}
            >
              <label htmlFor={urlId} className="mb-1.5 block text-caption text-ink-soft">
                {t('inspector.imageUrl')}
              </label>
              <div className="flex items-center gap-1.5">
                <Input
                  id={urlId}
                  inputSize="sm"
                  aria-label={t('inspector.imageUrl')}
                  value={draft}
                  onChange={(event) => setDraft(event.target.value)}
                  disabled={!!busy || disabled}
                  spellCheck={false}
                  placeholder="https://…"
                />
                <Button
                  type="submit"
                  variant="bare"
                  size="icon-sm"
                  className="size-8 flex-none rounded-row bg-sub"
                  aria-label={t('inspector.applyImageUrl')}
                  title={t('inspector.applyImageUrl')}
                  disabled={!!busy || disabled || !draft.trim() || draft.trim() === src}
                >
                  <ArrowRightIcon size="rail" />
                </Button>
              </div>
            </form>
            {focalPoint && src ? (
              <FocalPointPreview
                src={src}
                busy={busy}
                disabled={disabled}
                focalPoint={focalPoint}
                onUploadClick={() => input.current?.click()}
              />
            ) : (
              <Button
                variant="bare"
                className="group relative flex h-44 w-full overflow-hidden rounded-control bg-sub p-0"
                style={CHECKERBOARD_STYLE}
                aria-label={t('inspector.uploadImage')}
                aria-busy={!!busy || undefined}
                disabled={!!busy || disabled}
                onClick={() => input.current?.click()}
              >
                {src && <img src={src} alt={t('inspector.currentImage')} className="size-full object-contain" />}
                <span
                  className={`absolute inset-0 flex items-center justify-center bg-ink/15 transition-opacity group-hover:opacity-100 group-focus-visible:opacity-100 [@media(hover:none)]:opacity-100 ${busy ? 'opacity-100' : 'opacity-0'}`}
                >
                  <span className="flex items-center gap-1.5 rounded-row bg-surface px-3 py-2 text-label font-medium text-ink shadow-pop">
                    <UploadIcon size="rail" />
                    {busy === 'upload'
                      ? t('inspector.uploading')
                      : busy === 'url'
                        ? t('inspector.loading')
                        : t('inspector.uploadImage')}
                  </span>
                </span>
              </Button>
            )}
            {onClear && src && (
              <Button
                variant="bare"
                className="h-7 w-full rounded-row bg-sub text-label font-normal text-ink hover:bg-paper-deep"
                disabled={!!busy || disabled}
                onClick={() => {
                  onClear()
                  setOpen(false)
                }}
              >
                {t('inspector.removeImage')}
              </Button>
            )}
            {children && (
              <fieldset disabled={!!busy || disabled} className="disabled:opacity-50">
                {children}
              </fieldset>
            )}
            {error && (
              <p role="alert" className="text-caption text-accent-ink">
                {error}
              </p>
            )}
          </div>
        </PopoverContent>
      </Popover>
    </>
  )
}
