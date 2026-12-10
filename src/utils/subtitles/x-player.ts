const X_VIDEO_CONTAINER_SELECTOR = "[data-testid='videoPlayer'],[data-testid='videoComponent'],[data-testid='videoPlayerContainer']"

export function isXHost(hostname = location.hostname): boolean {
  return ["x.com", "twitter.com"].some(host => hostname === host || hostname.endsWith(`.${host}`))
}

export function xStatusId(href: string): string | null {
  try {
    const url = new URL(href, location.href)
    return isXHost(url.hostname) ? url.pathname.match(/^\/[^/]+\/status\/(\d+)(?:\/|$)/)?.[1] ?? null : null
  }
  catch {
    return null
  }
}

export function xVideoContainer(video: HTMLVideoElement): HTMLElement | null {
  return video.closest<HTMLElement>(X_VIDEO_CONTAINER_SELECTOR) ?? video.parentElement
}

/** X mounts the expanded carousel beside its conversation articles. */
export function isXMediaViewerVideo(video: HTMLVideoElement): boolean {
  return !video.closest("article") && !!video.closest("[role='dialog']") && !!video.closest(X_VIDEO_CONTAINER_SELECTOR)
}

function isVisibleMediaViewerVideo(video: HTMLVideoElement): boolean {
  const view = video.ownerDocument.defaultView
  if (!view || !isXMediaViewerVideo(video))
    return false
  const rect = video.getBoundingClientRect()
  let left = Math.max(0, rect.left)
  let right = Math.min(view.innerWidth, rect.right)
  let top = Math.max(0, rect.top)
  let bottom = Math.min(view.innerHeight, rect.bottom)
  // The carousel clips adjacent slides before the conversation sidebar.
  // Those videos can still intersect the window, so include each clipping
  // ancestor rather than treating the whole dialog as the media viewport.
  for (let element = video.parentElement; element; element = element.parentElement) {
    const style = view.getComputedStyle(element)
    const clipsX = /^(?:hidden|clip|auto|scroll)$/.test(style.overflowX || style.overflow)
    const clipsY = /^(?:hidden|clip|auto|scroll)$/.test(style.overflowY || style.overflow)
    if (clipsX || clipsY) {
      const bounds = element.getBoundingClientRect()
      if (clipsX) {
        left = Math.max(left, bounds.left)
        right = Math.min(right, bounds.right)
      }
      if (clipsY) {
        top = Math.max(top, bounds.top)
        bottom = Math.min(bottom, bounds.bottom)
      }
    }
    if (right <= left || bottom <= top)
      return false
    if (element.getAttribute("role") === "dialog")
      break
  }
  return right > left && bottom > top
}

/** Match Read Frog's X target priority without mounting subtitles on every reply. */
export function currentXVideo(): HTMLVideoElement | null {
  const candidates = Array.from(document.querySelectorAll<HTMLVideoElement>("article video,[role='dialog'] video")).filter((video) => {
    const rect = video.getBoundingClientRect()
    return video.isConnected && !video.closest("[aria-hidden='true']") && rect.width > 0 && rect.height > 0
      && (!!video.closest("article") || isXMediaViewerVideo(video))
  })
  const fullscreen = document.fullscreenElement
  const fullscreenVideo = candidates.find(video => fullscreen === video || fullscreen?.contains(video))
  if (fullscreenVideo)
    return fullscreenVideo
  if (xStatusId(location.href) && /\/(?:video|photo)\/\d+\/?$/.test(location.pathname) && document.querySelector("[role='dialog']:not([aria-hidden='true'])")) {
    // Adjacent slides stay mounted offscreen; replies and the obscured feed
    // must not take over when the reader moves from the video to an image.
    return candidates.find(isVisibleMediaViewerVideo) ?? null
  }
  const articles = candidates.filter(video => !!video.closest("article"))
  const focused = document.activeElement
  const interacting = articles.find((video) => {
    const container = video.closest<HTMLElement>("[data-testid='videoComponent']") ?? xVideoContainer(video)
    return container?.matches(":hover") || (focused && focused !== document.body && container?.contains(focused))
  })
  const statusId = xStatusId(location.href)
  const marked = articles.find(video => video.dataset.readomiXSubtitlePage === location.pathname)
  const preferred = statusId ? articles.filter(video => Array.from(video.closest("article")!.querySelectorAll<HTMLAnchorElement>("a[href]")).some(anchor => xStatusId(anchor.href) === statusId)) : []
  return interacting
    ?? (marked && (statusId || !marked.paused || !articles.some(video => !video.paused)) ? marked : null)
    ?? (preferred.length === 1 ? preferred[0] : null)
    ?? articles.find(video => !video.paused)
    ?? (articles.length === 1 ? articles[0] : null)
    ?? null
}

/** The article identifies a reply or quote even while the URL names the main post. */
export function xVideoIdentity(video: HTMLVideoElement): string {
  const article = video.closest("article")
  const timeLink = article?.querySelector("a[href] time")?.closest<HTMLAnchorElement>("a[href]")
  const own = timeLink ? xStatusId(timeLink.href) : null
  const linked = Array.from(article?.querySelectorAll<HTMLAnchorElement>("a[href]") ?? []).map(anchor => xStatusId(anchor.href)).find(Boolean)
  return own ?? linked ?? xStatusId(location.href) ?? location.pathname
}

const READOMI_CONTROLS_SELECTOR = "[data-readomi-video-controls],[data-readomi-controls-anchor]"

function nativeButtons(container: HTMLElement): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>("button,[role='button']")).filter(button => !button.closest(READOMI_CONTROLS_SELECTOR))
}

function controlsGroup(container: HTMLElement, video: HTMLVideoElement): HTMLElement | null {
  const explicit = container.querySelector<HTMLElement>("[data-testid='videoControls']")
  if (explicit)
    return explicit
  const videoRect = video.getBoundingClientRect()
  const view = video.ownerDocument.defaultView
  if (!view || videoRect.width <= 0 || videoRect.height <= 0)
    return null
  // Ads put their More button before playback controls, and idle players can
  // leave just a floating mute button. Neither identifies a playback row.
  const checked = new Set<HTMLElement>()
  const rows: HTMLElement[] = []
  for (const button of nativeButtons(container)) {
    if (!button.querySelector("svg") || button.getAttribute("aria-haspopup") === "menu")
      continue
    for (let group = button.parentElement; group && group !== container; group = group.parentElement) {
      if (checked.has(group) || group.contains(video))
        continue
      checked.add(group)
      const style = view.getComputedStyle(group)
      if (!["flex", "inline-flex"].includes(style.display) || !["row", "row-reverse", ""].includes(style.flexDirection))
        continue
      const rect = group.getBoundingClientRect()
      if (rect.width < videoRect.width * 0.75 || rect.height <= 0 || rect.height > Math.max(48, videoRect.height * 0.35)
        || rect.top < videoRect.top + videoRect.height / 2 || Math.abs(rect.bottom - videoRect.bottom) > 24) {
        continue
      }
      if (nativeButtons(group).filter(native => native.getAttribute("aria-haspopup") !== "menu").length >= 2) {
        rows.push(group)
        break
      }
    }
  }
  // A button above the playback row, such as the verified badge in the video
  // attribution, only reaches the overlay that wraps the whole control bar.
  return rows.find(row => !rows.some(other => other !== row && row.contains(other))) ?? null
}

/** The page's control group supplies its own visibility and idle timing. */
export function xVideoControls(video: HTMLVideoElement): HTMLElement | null {
  const container = video.closest<HTMLElement>("[data-testid='videoComponent']") ?? xVideoContainer(video)
  return container && container !== video.ownerDocument.body && container !== video.ownerDocument.documentElement ? controlsGroup(container, video) : null
}

/** X has no stable right-group class. Its last native button is the right edge. */
export function xVideoToolsStart(controls: HTMLElement): HTMLElement | null {
  const buttons = nativeButtons(controls)
  if (buttons.length < 2)
    return null
  let before: HTMLElement | null = buttons.at(-1)!
  while (before && before.parentElement !== controls)
    before = before.parentElement
  return before
}

/** X reveals controls on interaction or pause. Read Frog reserves at most 25%. */
export function xCaptionBottom(video: HTMLVideoElement, rect: { height: number }, captionInteracting = false): number | undefined {
  const container = video.closest<HTMLElement>("[data-testid='videoComponent']") ?? xVideoContainer(video)
  if (!container || rect.height <= 0)
    return undefined
  const controls = controlsGroup(container, video)
  if (!controls)
    return rect.height * 0.98
  let visible = container.matches(":hover, :focus-within") || video.paused || captionInteracting
  if (controls) {
    for (let element: HTMLElement | null = controls; element && container.contains(element); element = element.parentElement) {
      const style = getComputedStyle(element)
      if (style.display === "none" || style.visibility === "hidden" || style.visibility === "collapse" || style.opacity === "0") {
        visible = false
        break
      }
      if (element === container)
        break
    }
  }
  const measured = controls?.getBoundingClientRect().height ?? 0
  const height = measured > 0 && measured < rect.height ? measured : 60
  return rect.height * 0.98 - (visible ? Math.min(height, rect.height * 0.25) : 0)
}
