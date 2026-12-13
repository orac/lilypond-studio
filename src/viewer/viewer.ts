/** @fileoverview This script runs in the webview context of the PDF viewer.
 * It receives configuration via a data attribute.
 */

import { parseTexteditUri, sourceFileKey, type TexteditTarget } from '../shared/texteditUri';
import type { HostMessage, SourceRange, ViewerMessage } from '../shared/viewerMessages';

declare function acquireVsCodeApi(): any;

const vscodeApi = acquireVsCodeApi();

const vscode = {
	postMessage: (message: ViewerMessage) => vscodeApi.postMessage(message),
	getState: () => vscodeApi.getState(),
	setState: (state: unknown) => vscodeApi.setState(state),
};

/** Reports a failure to the extension host, which logs it and offers it to the user.
 *
 * Registered before anything else runs so that a fault in this script's own setup — a missing asset, a CSP violation — still reaches the log rather than dying in a DevTools console nobody opens.
 */
function reportError(message: string, error?: unknown) {
	const detail = error instanceof Error ? `${error.message}\n${error.stack ?? ''}` : error !== undefined ? String(error) : '';
	vscode.postMessage({ type: 'error', message: detail ? `${message}: ${detail}` : message });
}

window.addEventListener('error', (event: ErrorEvent) => {
	reportError(`Uncaught error at ${event.filename}:${event.lineno}`, event.error ?? event.message);
});

window.addEventListener('unhandledrejection', (event: PromiseRejectionEvent) => {
	reportError('Unhandled promise rejection', event.reason);
});

/** Sends a line to the extension's log channel, where a user can copy it into a bug report. */
function log(message: string) {
	vscode.postMessage({ type: 'log', message });
}

// Read configuration from data attribute
const configElement = document.getElementById('viewer-config');
const config = JSON.parse(configElement?.dataset.config || '{}');

const container = document.getElementById('pdf-container')!;
const loading = document.getElementById('loading')!;
const zoomLevelDisplay = document.getElementById('zoom-level')!;
const zoomControls = document.getElementById('zoom-controls')!;
const followCursorCheckbox = document.getElementById('follow-cursor') as HTMLElement & { checked: boolean };

log(`Webview loaded, PDF URL: ${config.pdfUrl}`);

// Zoom state
enum ZoomMode {
	Custom = 'custom',
	FitWidth = 'fit-width',
	FitPage = 'fit-page',
}

// PDF uses 72 points per inch, CSS uses 96 pixels per inch
// This scale factor converts PDF points to CSS pixels for actual size display
const ACTUAL_SIZE_SCALE = 96 / 72; // ≈ 1.333

let currentZoomMode: ZoomMode = ZoomMode.FitPage;
let currentScale = ACTUAL_SIZE_SCALE; // Default scale (will be calculated based on zoom mode)
let pdfDocument: any = null;
let currentRenderId = 0; // Used to cancel stale renders

/** Zoom anchor point - persists during rapid zoom operations */
interface ZoomAnchor {
	clientX: number;      // Cursor position in client coordinates
	clientY: number;
	pageIndex: number;    // Which page the cursor was over
	pageOffsetX: number;  // Cursor position relative to page element
	pageOffsetY: number;
	baseScale: number;    // Scale when anchor was captured
}
let zoomAnchor: ZoomAnchor | null = null;

/** Custom error for render cancellation */
class RenderCancelledError extends Error {
	constructor() {
		super('Render cancelled');
		this.name = 'RenderCancelledError';
	}
}

/** A rendered point-and-click link. */
interface TexteditLink extends TexteditTarget {
	element: HTMLAnchorElement;
}

/** Stored annotation (link) data (zoom-independent) */
interface StoredAnnotation {
	rect: number[];
	url: string;
	/** Where the link points, if it is a point-and-click link. */
	target: TexteditTarget | undefined;
}

interface StoredPage {
	page: any; // PDF.js page object
	annotations: StoredAnnotation[];
}

/** The rendered point-and-click links, keyed by the {@link sourceFileKey} of the file they point into. */
const linksBySource = new Map<string, TexteditLink[]>();

// Store loaded pages and annotations (populated by loadPdf, used by renderPages)
let storedPages: StoredPage[] = [];

let pdfjsLib: any;

function updateZoomDisplay() {
	// Show percentage relative to actual size (not raw PDF scale)
	const percentOfActual = Math.round((currentScale / ACTUAL_SIZE_SCALE) * 100);
	zoomLevelDisplay.textContent = percentOfActual + '%';

	// Grey out the percentage when in fit modes
	const isInFitMode = currentZoomMode === ZoomMode.FitWidth || currentZoomMode === ZoomMode.FitPage;
	zoomLevelDisplay.classList.toggle('fit-mode', isInFitMode);

	const fitWidthBtn = document.getElementById('zoom-fit-width')!;
	const fitPageBtn = document.getElementById('zoom-fit-page')!;

	fitWidthBtn.toggleAttribute('secondary', currentZoomMode !== ZoomMode.FitWidth);
	fitPageBtn.toggleAttribute('secondary', currentZoomMode !== ZoomMode.FitPage);
}

function calculateFitWidthScale(pageWidth: number): number {
	const containerWidth = container.clientWidth - 40; // Account for padding
	return containerWidth / pageWidth;
}

function calculateFitPageScale(pageWidth: number, pageHeight: number): number {
	const containerWidth = container.clientWidth - 40;
	const containerHeight = container.clientHeight - 40;
	const widthScale = containerWidth / pageWidth;
	const heightScale = containerHeight / pageHeight;
	return Math.min(widthScale, heightScale);
}

/** The pdf.js worker, created once and shared by every document this webview loads. */
let pdfWorkerPromise: Promise<any> | undefined;

/** Starts the pdf.js worker ourselves, bypassing pdf.js's own worker loading.
 *
 * Left to itself, pdf.js compares the worker's URL against `window.location` to decide whether it is same-origin. In a webview it always concludes that it is not — the document is `vscode-webview://…` while its resources come from `https://file+.vscode-resource.vscode-cdn.net` — so it wraps the worker in a blob that does `await import(<resource url>)`. That is a cross-origin module fetch from an opaque origin, the resource server refuses it, and the worker dies before it starts. pdf.js recovers by running the worker's code on the main thread, so pages still render, but they render on the UI thread and the failure surfaces as an alarming uncaught TypeError.
 *
 * Fetching the bundle and starting the `Worker` from a blob of its source avoids the cross-origin fetch, and handing pdf.js the live worker as a `port` skips its origin check altogether rather than trying to satisfy it. The worker bundle has no static imports, so nothing depends on where it is loaded from.
 */
async function startPdfWorker(): Promise<any> {
	const response = await fetch(config.pdfjsWorkerUri);
	if (!response.ok) {
		throw new Error(`Fetching the pdf.js worker returned ${response.status} ${response.statusText}`);
	}
	const blobUrl = URL.createObjectURL(new Blob([await response.text()], { type: 'text/javascript' }));
	return new pdfjsLib.PDFWorker({ port: new Worker(blobUrl, { type: 'module' }) });
}

/** How many documents loadPdf has started to open, so a load can tell when a newer one has overtaken it. */
let documentsOpened = 0;

/** The documents loadPdf has opened and not yet destroyed, by the order they were opened in. */
const openDocuments = new Map<number, any>();

/** Destroys the documents opened before `documentNumber`, freeing what pdf.js holds for them in the webview and its worker.
 *
 * Call it once the pages of document `documentNumber` have replaced theirs on screen: renderPages has by then cancelled any drawing of the old pages, and the canvases already drawn don't need their document.
 */
function destroyDocumentsBefore(documentNumber: number) {
	for (const [number, document] of openDocuments) {
		if (number < documentNumber) {
			openDocuments.delete(number);
			void document.destroy();
		}
	}
}

/** Loads the PDF document and extracts annotations. Called on initial load and when the PDF file changes.
 *
 * Destroys the previous document once the new one is on screen. A load that a newer one overtakes gives up, destroying its own document.
 */
async function loadPdf() {
	const documentNumber = ++documentsOpened;
	const throwIfOvertaken = () => {
		if (documentNumber !== documentsOpened) {
			throw new RenderCancelledError();
		}
	};
	try {
		pdfjsLib = await import(config.pdfjsUri);

		// If starting the worker fails, leave pdf.js to its own devices: it falls back to rendering on the main thread, which is slow but correct.
		pdfWorkerPromise ??= startPdfWorker().catch(error => {
			log(`Could not start the pdf.js worker (${error}); falling back to main-thread rendering.`);
			pdfjsLib.GlobalWorkerOptions.workerSrc = config.pdfjsWorkerUri;
			return undefined;
		});

		const started = performance.now();
		const loadingTask = pdfjsLib.getDocument({ url: config.pdfUrl, worker: await pdfWorkerPromise });
		const pdf = await loadingTask.promise;
		openDocuments.set(documentNumber, pdf);
		throwIfOvertaken();
		const opened = performance.now();

		// Load all pages and their annotations, into a list of this load's own so that one overtaken part way through can't mix its pages into the newer one's
		const pages: StoredPage[] = [];
		for (let pageNum = 1; pageNum <= pdf.numPages; pageNum++) {
			const page = await pdf.getPage(pageNum);
			const annotations = await page.getAnnotations();
			throwIfOvertaken();

			// Extract only the link annotations we care about
			const storedAnnotations: StoredAnnotation[] = [];
			for (const annotation of annotations) {
				const linkUrl = annotation.url || annotation.unsafeUrl;
				if (annotation.subtype === 'Link' && linkUrl) {
					storedAnnotations.push({
						rect: annotation.rect,
						url: linkUrl,
						target: parseTexteditUri(linkUrl),
					});
				}
			}

			pages.push({ page, annotations: storedAnnotations });
		}

		pdfDocument = pdf;
		storedPages = pages;
		const pagesRead = performance.now();

		loading.style.display = 'none';
		zoomControls.style.display = 'flex';

		// Now render the pages
		await renderPages();
		destroyDocumentsBefore(documentNumber);

		const shown = performance.now();
		const drawnBeforeShowing = container.querySelectorAll('canvas[width]').length;
		log(`Showed the PDF ${Math.round(shown - started)} ms after starting to load it: ${Math.round(opened - started)} ms to open it, ${Math.round(pagesRead - opened)} ms to read its ${pdf.numPages} pages and their links, ${Math.round(shown - pagesRead)} ms to lay them out and draw the ${drawnBeforeShowing} in view`);

		const sourceFiles = new Set(storedPages.flatMap(page => page.annotations.flatMap(annotation => annotation.target ? [annotation.target.filePath] : [])));
		vscode.postMessage({ type: 'ready', sourceFiles: [...sourceFiles] });
	} catch (error: any) {
		if (error instanceof RenderCancelledError) {
			// A newer load has taken over, so this one's document will never be shown
			if (documentNumber !== documentsOpened) {
				void openDocuments.get(documentNumber)?.destroy();
				openDocuments.delete(documentNumber);
			}
			return;
		}
		// A reload leaves the previous pages up rather than showing the loading message, so the message has to be shown again here
		loading.style.display = 'block';
		loading.textContent = 'Error loading PDF: ' + error.message;
		loading.innerHTML += '<br><br>See the LilyPond Studio output channel (View &gt; Output) for details.';
		reportError('Error loading PDF', error);
	}
}

/** A page laid out in the viewer whose canvas may not have been drawn yet. */
interface LaidOutPage {
	page: any; // PDF.js page object
	canvas: HTMLCanvasElement;
	/** The viewport to draw at, scaled up by the device pixel ratio. */
	scaledViewport: any;
	/** Whether drawing it has started. */
	drawn: boolean;
}

/** Draws pages that weren't drawn before the last render was swapped in, as they come near the view. Each render replaces it. */
let lazyPageObserver: IntersectionObserver | undefined;

/** The pdf.js render tasks under way, which a new render cancels: their canvases are about to be replaced. */
const activeRenderTasks = new Set<any>();

/** Draws a laid-out page into its canvas, unless that has already started.
 *
 * The canvas's bitmap is sized only here, so a page that is never drawn doesn't hold one.
 */
async function drawPage(laidOut: LaidOutPage, renderId: number) {
	if (laidOut.drawn) {
		return;
	}
	laidOut.drawn = true;
	const { page, canvas, scaledViewport } = laidOut;
	canvas.width = scaledViewport.width;
	canvas.height = scaledViewport.height;
	const task = page.render({ canvasContext: canvas.getContext('2d'), viewport: scaledViewport });
	activeRenderTasks.add(task);
	try {
		await task.promise;
	} catch (error: any) {
		if (error?.name === 'RenderingCancelledException') {
			throw new RenderCancelledError();
		}
		throw error;
	} finally {
		activeRenderTasks.delete(task);
	}
	if (renderId !== currentRenderId) {
		throw new RenderCancelledError();
	}
}

/** The indices of the pages now in the viewer that are at least partly in view. */
function visiblePageIndices(): number[] {
	const view = container.getBoundingClientRect();
	const indices: number[] = [];
	container.querySelectorAll('.pdf-page').forEach((pageElement, index) => {
		const bounds = pageElement.getBoundingClientRect();
		if (bounds.bottom > view.top && bounds.top < view.bottom) {
			indices.push(index);
		}
	});
	return indices;
}

/** Lays out all pages at the current scale, and draws the ones in view. Called after loadPdf and on zoom/resize changes.
 *
 * Drawing a page is by far the slowest part, so only the pages that were in view, and one either side, are drawn before the new pages are swapped in; the rest are drawn as they are scrolled near. Every page is laid out at its full size straight away, so scroll positions and point-and-click links work across the whole document.
 */
async function renderPages() {
	if (storedPages.length === 0) {
		return;
	}

	// Increment render ID to cancel any in-progress renders
	const renderId = ++currentRenderId;
	// Stop drawing the previous render's pages: they are about to be replaced
	lazyPageObserver?.disconnect();
	lazyPageObserver = undefined;
	for (const task of activeRenderTasks) {
		task.cancel();
	}

	// The pages to draw before swapping in: the ones in view now, and one either side, since the new pages are laid out where the old ones were. On first load nothing is in view, so nothing holds up the swap.
	const visible = visiblePageIndices();
	const firstToDraw = visible.length > 0 ? Math.max(0, Math.min(...visible) - 1) : 0;
	const lastToDraw = visible.length > 0 ? Math.min(storedPages.length - 1, Math.max(...visible) + 1) : -1;
	const laidOutPages: LaidOutPage[] = [];

	// Clear the link map. The pages are built off screen and swapped in at the end, so the old ones stay up until then: emptying the container first would scroll the view back to the top and flash it there while rendering.
	linksBySource.clear();
	const pages = document.createDocumentFragment();

	// Get base viewport from first page to calculate scales
	const baseViewport = storedPages[0].page.getViewport({ scale: 1.0 });

	// Calculate scale based on zoom mode
	let scale = currentScale;
	if (currentZoomMode === ZoomMode.FitWidth) {
		scale = calculateFitWidthScale(baseViewport.width);
		currentScale = scale;
	} else if (currentZoomMode === ZoomMode.FitPage) {
		scale = calculateFitPageScale(baseViewport.width, baseViewport.height);
		currentScale = scale;
	}

	updateZoomDisplay();

	// Get device pixel ratio for high-DPI rendering
	const dpr = window.devicePixelRatio || 1;

	// Lay out each page, without drawing it yet
	for (let pageNum = 0; pageNum < storedPages.length; pageNum++) {
		const { page, annotations } = storedPages[pageNum];

		// Calculate scale for comfortable viewing
		const viewport = page.getViewport({ scale: scale });
		// Create a scaled viewport for high-DPI rendering
		const scaledViewport = page.getViewport({ scale: scale * dpr });

		// Create page container
		const pageDiv = document.createElement('div');
		pageDiv.className = 'pdf-page';

		// Create the canvas at its logical size; drawPage sizes its bitmap at the scaled dimensions for sharp rendering
		const canvas = document.createElement('canvas');
		canvas.style.width = viewport.width + 'px';
		canvas.style.height = viewport.height + 'px';
		laidOutPages.push({ page, canvas, scaledViewport, drawn: false });

		pageDiv.appendChild(canvas);

		// Create link layer from stored annotations
		const linkLayer = document.createElement('div');
		linkLayer.className = 'page-links';
		linkLayer.style.width = viewport.width + 'px';
		linkLayer.style.height = viewport.height + 'px';

		for (const annotation of annotations) {
			const { rect, url: linkUrl, target } = annotation;
			const transform = viewport.transform;

			// Convert PDF coordinates to viewport coordinates. Add a little extra height because the bboxes are quite tight.
			const x = transform[0] * rect[0] + transform[4];
			const y = transform[3] * rect[3] + transform[5] - 1;
			const width = (rect[2] - rect[0]) * transform[0];
			const height = (rect[1] - rect[3]) * transform[3] + 1;

			const link = document.createElement('a');
			link.style.left = x + 'px';
			link.style.top = y + 'px';
			link.style.width = width + 'px';
			link.style.height = height + 'px';
			link.href = '#';
			link.title = linkUrl;
			linkLayer.appendChild(link);

			if (!target) {
				continue;
			}

			link.addEventListener('click', (e) => {
				e.preventDefault();
				vscode.postMessage({ type: 'click', target });
			});
			link.addEventListener('pointerenter', () => {
				vscode.postMessage({ type: 'hover', target });
			});
			link.addEventListener('pointerleave', () => {
				vscode.postMessage({ type: 'unhover' });
			});

			const key = sourceFileKey(target.filePath);
			let links = linksBySource.get(key);
			if (!links) {
				links = [];
				linksBySource.set(key, links);
			}
			links.push({ element: link, ...target });
		}

		pageDiv.appendChild(linkLayer);
		pages.appendChild(pageDiv);
	}

	// Draw the pages that will be in view before swapping in, so the view doesn't show blank pages in place of the old ones
	for (let pageNum = firstToDraw; pageNum <= lastToDraw; pageNum++) {
		await drawPage(laidOutPages[pageNum], renderId);
	}

	container.replaceChildren(pages);

	// Draw the rest as they come within a screenful of the view
	const pageByElement = new Map<Element, LaidOutPage>();
	const observer = new IntersectionObserver(entries => {
		for (const entry of entries) {
			const laidOut = pageByElement.get(entry.target);
			if (!entry.isIntersecting || !laidOut) {
				continue;
			}
			observer.unobserve(entry.target);
			drawPage(laidOut, renderId).catch(error => {
				if (!(error instanceof RenderCancelledError)) {
					reportError('Error drawing PDF page', error);
				}
			});
		}
	}, { root: container, rootMargin: '100% 0px' });
	for (const laidOut of laidOutPages) {
		const pageDiv = laidOut.canvas.parentElement;
		if (!laidOut.drawn && pageDiv) {
			pageByElement.set(pageDiv, laidOut);
			observer.observe(pageDiv);
		}
	}
	lazyPageObserver = observer;
}

/** The links nearest a cursor position: those starting closest to it on the same line. */
function linksNearestPosition(links: TexteditLink[], line: number, char: number): TexteditLink[] {
	const onLine = links.filter(link => link.line === line);
	const distance = (link: TexteditLink) => Math.abs(link.charStart - char);
	const nearest = Math.min(...onLine.map(distance));
	return onLine.filter(link => distance(link) === nearest);
}

/** The links starting within a selected range, inclusive at both ends. */
function linksInRange(links: TexteditLink[], range: SourceRange): TexteditLink[] {
	const afterStart = (link: TexteditLink) => link.line > range.startLine || (link.line === range.startLine && link.charStart >= range.startChar);
	const beforeEnd = (link: TexteditLink) => link.line < range.endLine || (link.line === range.endLine && link.charStart <= range.endChar);
	return links.filter(link => afterStart(link) && beforeEnd(link));
}

/** Highlights the notation for a cursor or selection in a source file, replacing any previous highlight.
 *
 * A bare cursor highlights the nearest link on its line, briefly; a selection highlights every link in it until the selection changes. A file this PDF has no links into clears the highlight.
 *
 * @param scroll whether to bring the highlight into view when follow-cursor is on
 */
function highlightRange(range: SourceRange, scroll: boolean) {
	document.querySelectorAll('.highlight').forEach(el => el.remove());

	const links = linksBySource.get(sourceFileKey(range.filePath)) ?? [];
	const isCursor = range.startLine === range.endLine && range.startChar === range.endChar;
	const matching = isCursor ? linksNearestPosition(links, range.startLine, range.startChar) : linksInRange(links, range);
	const highlights: HTMLElement[] = [];

	for (const { element: link } of matching) {
		const highlight = document.createElement('div');
		highlights.push(highlight);
		highlight.className = 'highlight';
		highlight.style.left = link.style.left;
		highlight.style.top = link.style.top;
		highlight.style.width = link.style.width;
		highlight.style.height = link.style.height;
		link.parentElement?.appendChild(highlight);

		if (isCursor) {
			setTimeout(() => {
				highlight.style.opacity = '0';
				setTimeout(() => highlight.remove(), 300);
			}, 2000);
		}
	}

	if (scroll && followCursorCheckbox.checked) {
		scrollIntoViewIfHidden(highlights);
	}
}

/** Scrolls the viewer to centre the one of `elements` nearest the view, unless one of them is already wholly on screen.
 *
 * Leaving visible notation where it is keeps the PDF still while you type, and when you click in it: point-and-click moves the cursor, which highlights what you clicked. Music engraved more than once, such as a variable used in several scores or a `\repeat unfold`, highlights every copy, so the copy you clicked must keep the view still even if an earlier copy is off screen.
 */
function scrollIntoViewIfHidden(elements: HTMLElement[]) {
	if (elements.length === 0) {
		return;
	}
	const view = container.getBoundingClientRect();
	const isWhollyVisible = (bounds: DOMRect) => bounds.top >= view.top && bounds.bottom <= view.bottom && bounds.left >= view.left && bounds.right <= view.right;
	const distanceFromView = (bounds: DOMRect) => Math.max(0, view.top - bounds.top, bounds.bottom - view.bottom);

	const withBounds = elements.map(element => ({ element, bounds: element.getBoundingClientRect() }));
	if (withBounds.some(({ bounds }) => isWhollyVisible(bounds))) {
		return;
	}
	const nearest = withBounds.reduce((best, candidate) => distanceFromView(candidate.bounds) < distanceFromView(best.bounds) ? candidate : best);
	nearest.element.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'smooth' });
}

// Zoom functions
function setZoom(scale: number, mode: ZoomMode) {
	currentScale = scale;
	currentZoomMode = mode;
	zoomAnchor = null; // Clear any wheel zoom anchor
	reRenderPdf();
}

function zoomIn() {
	const newScale = Math.min(currentScale * 1.2, 5.0 * ACTUAL_SIZE_SCALE);
	setZoom(newScale, ZoomMode.Custom);
}

function zoomOut() {
	const newScale = Math.max(currentScale / 1.2, 0.1 * ACTUAL_SIZE_SCALE);
	setZoom(newScale, ZoomMode.Custom);
}

function setZoomFitWidth() {
	if (!pdfDocument) {
		return;
	}
	currentZoomMode = ZoomMode.FitWidth;
	reRenderPdf();
}

function setZoomFitPage() {
	if (!pdfDocument) {
		return;
	}
	currentZoomMode = ZoomMode.FitPage;
	reRenderPdf();
}

function setZoom100() {
	setZoom(ACTUAL_SIZE_SCALE, ZoomMode.Custom);
}

/** Where the middle of the view was before a re-render, as fractions of the scrollable size, so it can be put back at the new scale. */
let reRenderAnchor: { x: number; y: number } | undefined;

/** Redraws the loaded PDF into the canvas to reflect updated zoom settings, keeping the middle of the view where it was */
function reRenderPdf() {
	// Ignore scroll events until the new pages are in place: swapping them in moves the scroll position before it's restored
	scrollListenerEnabled = false;
	// If a render is already pending, keep its anchor: the container may be showing a half-finished render now
	reRenderAnchor ??= {
		x: container.scrollWidth > 0 ? (container.scrollLeft + container.clientWidth / 2) / container.scrollWidth : 0,
		y: container.scrollHeight > 0 ? (container.scrollTop + container.clientHeight / 2) / container.scrollHeight : 0,
	};
	// Re-render with new scale (no need to reload PDF)
	renderPages().then(() => {
		const anchor = reRenderAnchor;
		reRenderAnchor = undefined;
		if (anchor) {
			container.scrollLeft = anchor.x * container.scrollWidth - container.clientWidth / 2;
			container.scrollTop = anchor.y * container.scrollHeight - container.clientHeight / 2;
		}
		// Save the new zoom settings and position once the scroll events from restoring it have passed
		setTimeout(() => {
			scrollListenerEnabled = true;
			saveState();
		}, 0);
	}).catch((error) => {
		if (!(error instanceof RenderCancelledError)) {
			reRenderAnchor = undefined;
			scrollListenerEnabled = true;
			throw error;
		}
	});
}

// State persistence
function saveState() {
	const state = {
		scrollTop: container.scrollTop,
		scrollLeft: container.scrollLeft,
		scale: currentScale,
		zoomMode: currentZoomMode,
		followCursor: followCursorCheckbox.checked,
	};
	vscode.setState(state);
}

function restoreState() {
	const state = vscode.getState();
	if (state) {
		if (state.scrollTop !== undefined) {
			container.scrollTop = state.scrollTop;
		}
		if (state.scrollLeft !== undefined) {
			container.scrollLeft = state.scrollLeft;
		}
		if (state.scale !== undefined) {
			currentScale = state.scale;
		}
		if (state.zoomMode !== undefined) {
			currentZoomMode = state.zoomMode;
		}
	}
}

// The follow-cursor checkbox is on unless it was turned off in this preview before, e.g. before VS Code restarted
followCursorCheckbox.checked = vscode.getState()?.followCursor ?? true;

/** The cursor or selection most recently synced from a source file, so ticking the checkbox can catch up with where you are now. */
let lastSyncedRange: SourceRange | undefined;

followCursorCheckbox.addEventListener('change', () => {
	saveState();
	if (followCursorCheckbox.checked && lastSyncedRange) {
		highlightRange(lastSyncedRange, true);
	}
});

// Save state on scroll
let scrollListenerEnabled = true;
container.addEventListener('scroll', () => {
	if (scrollListenerEnabled) {
		saveState();
	}
});

// Zoom button event listeners
document.getElementById('zoom-in')!.addEventListener('click', zoomIn);
document.getElementById('zoom-out')!.addEventListener('click', zoomOut);
document.getElementById('zoom-fit-width')!.addEventListener('click', setZoomFitWidth);
document.getElementById('zoom-fit-page')!.addEventListener('click', setZoomFitPage);
document.getElementById('zoom-100')!.addEventListener('click', setZoom100);

// Keyboard shortcuts
document.addEventListener('keydown', (e) => {
	// Ctrl/Cmd + Plus/Equals for zoom in
	if ((e.ctrlKey || e.metaKey) && (e.key === '+' || e.key === '=')) {
		e.preventDefault();
		zoomIn();
	}
	// Ctrl/Cmd + Minus for zoom out
	else if ((e.ctrlKey || e.metaKey) && e.key === '-') {
		e.preventDefault();
		zoomOut();
	}
});

// Mouse wheel zoom with Ctrl/Cmd - zooms centered on pointer position
container.addEventListener('wheel', (e) => {
	if (e.ctrlKey || e.metaKey) {
		e.preventDefault();

		const factor = e.deltaY < 0 ? 1.2 : 1 / 1.2;
		const newScale = Math.min(Math.max(currentScale * factor, 0.1 * ACTUAL_SIZE_SCALE), 5.0 * ACTUAL_SIZE_SCALE);

		if (newScale === currentScale) {
			return;
		}

		// If no anchor exists (first zoom in sequence), capture it now
		// If anchor exists (rapid zoom), keep the original anchor point
		if (!zoomAnchor) {
			// Find which page the cursor is over and calculate offset within that page
			const pageElements = container.querySelectorAll('.pdf-page');
			let pageIndex = 0;
			let pageOffsetX = 0;
			let pageOffsetY = 0;

			for (let i = 0; i < pageElements.length; i++) {
				const pageRect = pageElements[i].getBoundingClientRect();
				if (e.clientY <= pageRect.bottom) {
					pageIndex = i;
					pageOffsetX = e.clientX - pageRect.left;
					pageOffsetY = e.clientY - pageRect.top;
					break;
				}
				// If past last page, use the last page
				if (i === pageElements.length - 1) {
					pageIndex = i;
					pageOffsetX = e.clientX - pageRect.left;
					pageOffsetY = e.clientY - pageRect.top;
				}
			}

			zoomAnchor = {
				clientX: e.clientX,
				clientY: e.clientY,
				pageIndex,
				pageOffsetX,
				pageOffsetY,
				baseScale: currentScale
			};
		}

		currentScale = newScale;
		currentZoomMode = ZoomMode.Custom;
		saveState();

		renderPages().then(() => {
			if (zoomAnchor) {
				// Calculate scale factor from original anchor to current scale
				const scaleFactor = currentScale / zoomAnchor.baseScale;

				// Find the same page after re-render
				const pageElements = container.querySelectorAll('.pdf-page');
				const page = pageElements[zoomAnchor.pageIndex];
				if (page) {
					const pageRect = page.getBoundingClientRect();

					// Where is the anchor point now (scaled position within page)
					const newPageOffsetX = zoomAnchor.pageOffsetX * scaleFactor;
					const newPageOffsetY = zoomAnchor.pageOffsetY * scaleFactor;

					// Current screen position of that point
					const currentScreenX = pageRect.left + newPageOffsetX;
					const currentScreenY = pageRect.top + newPageOffsetY;

					// Adjust scroll to put that point back under the cursor
					container.scrollLeft += currentScreenX - zoomAnchor.clientX;
					container.scrollTop += currentScreenY - zoomAnchor.clientY;
					saveState();
				}

				// Clear anchor after successful render
				zoomAnchor = null;
			}
		}).catch((error) => {
			if (!(error instanceof RenderCancelledError)) {
				throw error;
			}
			// Don't clear anchor on cancellation - next render will use it
		});
	}
}, { passive: false });

// Pinch-to-zoom support for touchpads
container.addEventListener('gesturestart', (e: any) => {
	e.preventDefault();
});

container.addEventListener('gesturechange', (e: any) => {
	e.preventDefault();
	if (e.scale > 1) {
		zoomIn();
	} else if (e.scale < 1) {
		zoomOut();
	}
});

container.addEventListener('gestureend', (e: any) => {
	e.preventDefault();
});

// Window resize handler for fit modes
let resizeTimeout: number | undefined;
window.addEventListener('resize', () => {
	// Only react to resize in fit modes
	if (currentZoomMode === ZoomMode.FitWidth || currentZoomMode === ZoomMode.FitPage) {
		// Debounce resize events to avoid too many re-renders
		if (resizeTimeout) {
			clearTimeout(resizeTimeout);
		}
		resizeTimeout = window.setTimeout(() => {
			reRenderPdf();
		}, 200);
	}
});

// Listen for sync messages from VS Code
window.addEventListener('message', (event: MessageEvent<HostMessage>) => {
	const message = event.data;
	switch (message.type) {
		case 'sync':
			lastSyncedRange = message.range;
			highlightRange(message.range, message.scroll);
			break;
		case 'reload':
			// Save current state, unless a reload is already under way: the position it saved is the one to go back to
			if (scrollListenerEnabled) {
				saveState();
			}
			// Disable scroll listener to prevent saving incorrect scroll positions during reload
			scrollListenerEnabled = false;
			// Reload the PDF, leaving the old pages on screen until renderPages replaces them
			linksBySource.clear();
			storedPages = [];
			// Restore zoom state variables before rendering so loadPdf uses correct settings
			const state = vscode.getState();
			if (state) {
				if (state.scale !== undefined) {
					currentScale = state.scale;
				}
				if (state.zoomMode !== undefined) {
					currentZoomMode = state.zoomMode;
				}
			}
			// Load PDF, then restore scroll position
			loadPdf().then(() => {
				setTimeout(() => {
					restoreState();
					// Re-enable scroll listener after restoration is complete
					scrollListenerEnabled = true;
				}, 0);
			}).catch((error) => {
				if (!(error instanceof RenderCancelledError)) {
					throw error;
				}
				// Re-enable scroll listener even if cancelled
				scrollListenerEnabled = true;
			});
			break;
	}
});

loadPdf().then(() => {
	// Restore scroll position
	restoreState();

	// Update button states after a brief delay to ensure custom elements are initialized
	setTimeout(() => {
		updateZoomDisplay();
	}, 0);
}).catch((error) => {
	if (!(error instanceof RenderCancelledError)) {
		throw error;
	}
});
