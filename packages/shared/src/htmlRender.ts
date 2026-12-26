import { HTML_RENDER_THEME_VARIABLE_PATTERN } from "@t3tools/contracts";

/** Characters stripped from a theme value, so it cannot end its declaration or the style element. */
const THEME_VALUE_UNSAFE = /[;{}<>]/g;

/**
 * Remote HTTPS images, media and scripts load only when allowed: each is an
 * outbound request an agent-written page makes as soon as it renders.
 */
export const htmlRenderCsp = (allowRemoteContent = false) => {
  const remote = allowRemoteContent ? " https:" : "";
  return `default-src 'none'; img-src data:${remote}; media-src data:${remote}; style-src 'unsafe-inline'; script-src 'unsafe-inline'${remote}; base-uri 'none'; form-action 'none'; frame-src 'none'; object-src 'none'`;
};
export interface HtmlRenderTheme {
  readonly appearance: "light" | "dark";
  readonly variables: Readonly<Record<string, string>>;
}

/** The tallest an inline page grows; the rest scrolls inside it or opens full screen. */
export const HTML_RENDER_MAX_FIT_HEIGHT = 20_000;
/** The tallest page height measured, and shown full screen. */
export const HTML_RENDER_MAX_CONTENT_HEIGHT = 100_000;
/** A page's image gallery: at most this many images and source characters, around the click. */
export const HTML_RENDER_GALLERY_MAX_IMAGES = 200;
export const HTML_RENDER_GALLERY_MAX_CHARS = 32 * 1024 * 1024;
export const HTML_RENDER_MIN_FIT_HEIGHT = 120;
/** The default chat column (56rem) less its row padding. */
export const HTML_RENDER_COLUMN_WIDTH = 880;
/** `--chart-2..6`; `--chart-1` is the palette's primary color. */
export const HTML_RENDER_CHART_COLORS = {
  light: ["#0d9488", "#d97706", "#9333ea", "#e11d48", "#65a30d"],
  dark: ["#2dd4bf", "#fbbf24", "#c084fc", "#fb7185", "#a3e635"],
} as const;

/**
 * The page height, gutter included. A page shorter than its frame reports its
 * own height rather than the frame's, and absolutely positioned overflow still
 * counts. Shared by the inline bootstrap and the desktop preview.
 *
 * Without overflow, `scrollHeight` is only the frame height, so out-of-flow
 * content that exactly fills the frame would read as the root box's height and
 * the frame would shrink and grow forever. Then the lowest element bottom
 * counts too, cut off at any ancestor that clips its overflow. Fixed elements
 * and everything inside them follow the frame, so they are skipped. The walk
 * stops after {@link HTML_RENDER_MEASURE_ELEMENT_LIMIT} elements.
 */
export const HTML_RENDER_MEASURE_ELEMENT_LIMIT = 5000;
export const HTML_RENDER_MEASURE_SOURCE = `(()=>{const r=document.documentElement,c=r.clientHeight;if(r.scrollHeight>c)return Math.min(${HTML_RENDER_MAX_CONTENT_HEIGHT},Math.ceil(r.scrollHeight));let h=r.getBoundingClientRect().height,n=0;const walk=(p,clip)=>{for(const e of p.children){if(++n>${HTML_RENDER_MEASURE_ELEMENT_LIMIT})return;const s=getComputedStyle(e);if(s.position==='fixed')continue;const b=e.getBoundingClientRect().bottom+scrollY;h=Math.max(h,Math.min(b,clip));walk(e,s.overflowX!=='visible'||s.overflowY!=='visible'?Math.min(clip,b):clip)}};if(h<c-1)walk(r,Infinity);return Math.min(${HTML_RENDER_MAX_CONTENT_HEIGHT},Math.ceil(h))})()`;

export interface HtmlRenderMeasurement {
  readonly height: number;
  readonly viewportWidth: number;
  readonly viewportHeight: number;
  /** The page itself changed (DOM, a resource or fonts) since the last measurement. */
  readonly changed?: boolean;
}

/** A page's `height` message, or null when any field is missing, non-finite or out of range. */
export function readHtmlRenderMeasurement(value: unknown): HtmlRenderMeasurement | null {
  if (!value || typeof value !== "object") return null;
  const { height, viewportWidth, viewportHeight, changed } = value as Record<string, unknown>;
  const valid = [height, viewportWidth, viewportHeight].every(
    (entry) =>
      typeof entry === "number" &&
      Number.isFinite(entry) &&
      entry >= 0 &&
      entry <= HTML_RENDER_MAX_CONTENT_HEIGHT,
  );
  return valid
    ? {
        height: height as number,
        viewportWidth: viewportWidth as number,
        viewportHeight: viewportHeight as number,
        changed: changed === true,
      }
    : null;
}

export type HtmlRenderSizingMode = "fit" | "capped" | "paused";
export interface HtmlRenderFitState {
  /** The inline frame height. */
  readonly height: number;
  readonly mode: HtmlRenderSizingMode;
  readonly width: number | null;
  /** Consecutive expanding rounds whose overflow keeps the same size or proportion. */
  readonly run: {
    readonly startHeight: number;
    readonly rounds: number;
    readonly excess: number;
    readonly ratio: number;
  } | null;
  /**
   * While paused, the page height expected at the frozen frame height: predicted
   * from the loop when it pauses, then as last measured there.
   */
  readonly pausedContent?: number | null;
  /**
   * While paused, whether the page changed since `pausedContent` was set, so a
   * change reported before the frozen height landed still counts. Unset until a
   * remounted page's first measurement, whose load is not a change.
   */
  readonly pausedChange?: boolean;
}

export const HTML_RENDER_LOOP_ROUNDS = 4;

export const initialHtmlRenderFit = (
  height: number,
  limit: number = HTML_RENDER_MAX_FIT_HEIGHT,
  paused?: { readonly width: number },
): HtmlRenderFitState => ({
  height: clampFit(height, limit),
  mode: paused ? "paused" : "fit",
  width: paused?.width ?? null,
  run: null,
  pausedContent: null,
});

const clampFit = (height: number, limit: number) =>
  Math.max(HTML_RENDER_MIN_FIT_HEIGHT, Math.min(limit, Math.ceil(height)));

/** Proportional growth counts only for real percentage heights, not a few pixels on a tall frame. */
const MIN_LOOP_RATIO = 1.05;

/**
 * Fits the inline frame to a measurement. A page whose height follows its frame
 * (`100vh` plus padding, percentage heights) grows by the same amount or
 * proportion every time the frame grows, with nothing else on the page
 * changing; after {@link HTML_RENDER_LOOP_ROUNDS} such rounds the height
 * freezes where the run started and sizing pauses. Rounds where the page itself
 * changed (an animation, rows on a timer, images decoding) never count, so
 * steady growth keeps fitting; a script that resizes content from the frame
 * height grows to `limit` instead.
 *
 * A paused page resumes when it changes or its width changes and its height
 * at the frozen frame differs from the last one there, or when the reader
 * retries. A drag-resize alone therefore keeps a frame-sized page paused.
 * `limit` is the inline cap; full screen passes the content cap.
 */
export function nextHtmlRenderFit(
  state: HtmlRenderFitState,
  measurement: HtmlRenderMeasurement,
  limit: number = HTML_RENDER_MAX_FIT_HEIGHT,
): HtmlRenderFitState {
  const content = Math.ceil(measurement.height);
  const widthChanged = state.width !== null && state.width !== measurement.viewportWidth;
  const expected = state.pausedContent ?? null;
  // A remounted page has no height to compare yet, so a new width measures it again.
  if (state.mode === "paused" && !(widthChanged && expected === null)) {
    if (state.width === null) return { ...state, width: measurement.viewportWidth };
    const tracking = state.pausedChange !== undefined;
    const change = state.pausedChange === true || (tracking && measurement.changed === true);
    // Only a measurement at the frozen height says how tall the page is now.
    if (Math.abs(measurement.viewportHeight - state.height) > 1)
      return change === state.pausedChange ? state : { ...state, pausedChange: change };
    const resumed =
      expected !== null && (change || widthChanged) && Math.abs(content - expected) > 1;
    if (!resumed)
      return expected === content && state.pausedChange === false && !widthChanged
        ? state
        : {
            ...state,
            width: measurement.viewportWidth,
            pausedContent: content,
            pausedChange: false,
          };
  }
  const base: HtmlRenderFitState = {
    height: state.height,
    mode: "fit",
    run: widthChanged || state.mode === "paused" ? null : state.run,
    width: measurement.viewportWidth,
    pausedContent: null,
  };
  const height = clampFit(content, limit);
  const mode = content > limit ? "capped" : "fit";
  // Only a measurement taken at the height last applied completes a round.
  const completed = Math.abs(measurement.viewportHeight - base.height) <= 1;
  const expanding = completed && mode === "fit" && content > measurement.viewportHeight + 1;
  if (!expanding || measurement.changed === true) {
    // A measurement from before the last resize landed neither ends nor extends a run.
    return { ...base, height, mode, run: completed ? null : base.run };
  }
  const excess = content - measurement.viewportHeight;
  const ratio = content / Math.max(1, measurement.viewportHeight);
  const previous = base.run;
  const sameExcess = previous !== null && Math.abs(excess - previous.excess) <= 2;
  const continues =
    sameExcess ||
    (previous !== null && ratio >= MIN_LOOP_RATIO && Math.abs(ratio - previous.ratio) <= 0.01);
  const run = continues
    ? { ...previous!, rounds: previous!.rounds + 1, excess, ratio }
    : { startHeight: base.height, rounds: 1, excess, ratio };
  if (run.rounds >= HTML_RENDER_LOOP_ROUNDS)
    return {
      ...base,
      height: run.startHeight,
      mode: "paused",
      run: null,
      // What the same loop measures at the frozen height; anything else is the page changing.
      pausedContent: sameExcess ? run.startHeight + excess : Math.ceil(run.startHeight * ratio),
      pausedChange: false,
    };
  return { ...base, height, mode, run };
}

// Native scrollIntoView also scrolls every scroller outside a framed page, such as the chat
// around an inline render. In a contained frame it scrolls each scroller inside the page and
// then the page's own viewport, innermost first, aligning the target as the browser would
// (block, inline, scroll-margin, scroll-padding, clamped offsets), and stops there. A fixed
// target or ancestor leaves the viewport alone, and an element with no layout box does
// nothing, as natively. Percentage scroll-padding resolves against the scrollport, and inline
// start and end follow a right-to-left scroller. Ported from T3 Code (#38832).
const CONTAINED_SCROLL_INTO_VIEW = `Element.prototype.scrollIntoView=function(v){if(!this.getClientRects().length)return;var o=v!==null&&(typeof v==="object"||typeof v==="function")?v:{block:v===undefined||v===null||v?"start":"end"},B=o.block||"start",I=o.inline||"nearest",H=o.behavior||"auto",m=function(z){return parseFloat(z)||0;},g=getComputedStyle(this),r=this.getBoundingClientRect(),t=r.top-m(g.scrollMarginTop),b=r.bottom+m(g.scrollMarginBottom),l=r.left-m(g.scrollMarginLeft),R=r.right+m(g.scrollMarginRight),x=0,y=0,e=this,f=g.position==="fixed",d=function(a,z,lo,hi,k){var L=z-a>hi-lo;return k==="start"?a-lo:k==="end"?z-hi:k==="center"?(a+z-lo-hi)/2:a<lo&&z>hi?0:a<lo?L?z-hi:a-lo:z>hi?L?a-lo:z-hi:0;},w=function(top,left,c,s,go){var p=function(n){var x=s["scrollPadding"+n];return /%$/.test(x)?parseFloat(x)/100*(n==="Top"||n==="Bottom"?c.clientHeight:c.clientWidth):m(x);},r2=s.direction==="rtl",J=r2&&I==="start"?"end":r2&&I==="end"?"start":I,n=r2?c.clientWidth-c.scrollWidth:0,dy=d(t-y,b-y,top+p("Top"),top+c.clientHeight-p("Bottom"),B),dx=d(l-x,R-x,left+p("Left"),left+c.clientWidth-p("Right"),J);dy=Math.max(-c.scrollTop,Math.min(c.scrollHeight-c.clientHeight-c.scrollTop,dy));dx=Math.max(n-c.scrollLeft,Math.min(n+c.scrollWidth-c.clientWidth-c.scrollLeft,dx));if(dx||dy)go({left:dx,top:dy,behavior:H});x+=dx;y+=dy;},u=document.scrollingElement||document.documentElement;while(!f){e=e.assignedSlot||e.parentElement||(e.getRootNode&&e.getRootNode().host);if(!e)break;if(e===u||e===document.documentElement)continue;var h=getComputedStyle(document.documentElement),s=getComputedStyle(e),c=e.getBoundingClientRect();if(e===document.body&&h.overflowX+h.overflowY==="visiblevisible")continue;if(/auto|scroll|hidden/.test(s.overflowX+s.overflowY))w(c.top+e.clientTop,c.left+e.clientLeft,e,s,e.scrollBy.bind(e));f=s.position==="fixed";}if(!f)w(0,0,u,getComputedStyle(u),window.scrollBy.bind(window));};`;

export const HTML_RENDER_MAX_MESSAGE_CHARS = 4000;
/** A page request to the host; the host answers each id once over the same port. */
export type HtmlRenderPageRequest =
  | {
      readonly id: number;
      readonly type: "sendMessage";
      readonly value: string;
      /** The page's own user activation, read with the getter captured before page scripts. */
      readonly userActive: boolean;
    }
  | {
      readonly id: number;
      readonly type: "setState";
      readonly value: unknown;
      /** As for `sendMessage`: saving state, but not clearing it, needs the reader's input. */
      readonly userActive: boolean;
    };

export function readHtmlRenderPageRequest(value: unknown): HtmlRenderPageRequest | null {
  if (!value || typeof value !== "object") return null;
  const record = value as Record<string, unknown>;
  const id = record.id;
  if (typeof id !== "number" || !Number.isSafeInteger(id) || id < 1) return null;
  if (record.type === "sendMessage") {
    const text = record.value;
    if (typeof text !== "string" || !text.trim() || text.length > HTML_RENDER_MAX_MESSAGE_CHARS)
      return null;
    return { id, type: "sendMessage", value: text, userActive: record.userActive === true };
  }
  if (record.type === "setState")
    return { id, type: "setState", value: record.value, userActive: record.userActive === true };
  return null;
}

// window.f5 for interactive pages. Requests go over the bridge port with an id; the host
// answers each once. Activation is read with the native getter captured before page scripts
// run, so a page cannot claim a click it never had. One message can be pending at a time.
const INTERACTIVE_API = String.raw`
    const activation=navigator.userActivation,isActive=activation&&Object.getOwnPropertyDescriptor(Object.getPrototypeOf(activation),'isActive')?.get?.bind(activation);
    const waiting=new Map();let nextId=0,sending=false;
    const settle=d=>{const p=waiting.get(d.id);if(!p)return;waiting.delete(d.id);if(typeof d.error==='string')p.fail(new Error(d.error));else p.ok(d.value)};
    const ask=(type,value,extra)=>new Promise((ok,fail)=>{const id=++nextId;try{send({f5HtmlRender:__f5Bridge,type:'request',value:{id,type,value,...extra}})}catch(error){fail(new TypeError('This value cannot be sent to F5.'));return}waiting.set(id,{ok,fail})});
    Object.defineProperty(window,'f5',{value:Object.freeze({
      sendMessage(text){if(typeof text!=='string'||!text.trim()||text.length>${HTML_RENDER_MAX_MESSAGE_CHARS})return Promise.reject(new TypeError('A message is 1 to ${HTML_RENDER_MAX_MESSAGE_CHARS} characters.'));if(sending)return Promise.reject(new Error('Another message is awaiting the user.'));const userActive=isActive?.()===true;if(!userActive)return Promise.reject(new Error('Messages can only be sent from a click or key press.'));sending=true;return ask('sendMessage',text,{userActive}).finally(()=>{sending=false})},
      setState(state){if(state!==null&&state!==undefined&&(typeof state!=='object'||Array.isArray(state)))return Promise.reject(new TypeError('State is a plain object, or null to clear it.'));if(state==null)return ask('setState',null,{userActive:false});const userActive=isActive?.()===true;if(!userActive)return Promise.reject(new Error('State can only be saved from a click or key press.'));return ask('setState',state,{userActive})}
    }),enumerable:true});`;

/** First-policy CSP and an opaque-origin iframe are both required by callers. */
export function htmlRenderDocument(
  html: string,
  theme: HtmlRenderTheme,
  bridgeId = "",
  options: {
    readonly allowRemoteContent?: boolean;
    /** Keeps the page's scrollIntoView calls inside it, for frames inline in the chat. */
    readonly containScroll?: boolean;
    /** Exposes `window.f5`, so the page can send a message or tell the agent its state. */
    readonly interactive?: boolean;
    /** Lays the page out at the device width, for a phone's web view. */
    readonly viewport?: boolean;
    /**
     * Lets the document scroll itself. Bridged frames switch this on through `sizing`; a
     * document without a bridge, like a phone's full-screen page, needs it from the start.
     */
    readonly scrollable?: boolean;
  } = {},
): string {
  const variables = Object.entries(theme.variables)
    .filter(([key]) => HTML_RENDER_THEME_VARIABLE_PATTERN.test(key))
    .map(([key, value]) => `${key}:${value.replace(THEME_VALUE_UNSAFE, "")}`)
    .join(";");
  const script =
    `const __f5Bridge=${JSON.stringify(bridgeId).replaceAll("<", "\\u003c")};` +
    String.raw`(()=>{
    if(parent===window||!__f5Bridge)return;
    ` +
    (options.containScroll ? CONTAINED_SCROLL_INTO_VIEW : "") +
    String.raw`
    const channel=new MessageChannel(),send=channel.port1.postMessage.bind(channel.port1);
    const emit=(type,value)=>send({f5HtmlRender:__f5Bridge,type,value});
    const read={};for(const key of ['key','code','metaKey','ctrlKey','shiftKey','altKey','repeat','isComposing']){const getter=Object.getOwnPropertyDescriptor(KeyboardEvent.prototype,key)?.get;if(getter)read[key]=Function.prototype.call.bind(getter)}
    const prevent=Function.prototype.call.bind(Event.prototype.preventDefault);
    const root=document.documentElement;
    ` +
    (options.interactive ? INTERACTIVE_API : "const settle=()=>{};") +
    String.raw`
    let shortcuts=[],scroll=false,inner=false,mutation;channel.port1.onmessage=e=>{if(e.data?.type==='response'){settle(e.data);return}if(e.data?.type==='shortcuts')shortcuts=e.data.value;if(e.data?.type==='sizing'){const v=e.data.value;scroll=v==='scroll'||v==='scroll-inner';inner=v==='scroll-inner';if(scroll)root.style.setProperty('overflow','auto');else root.style.removeProperty('overflow');mutation?.takeRecords();last='';invalidate()}if(e.data?.type==='theme'){const t=e.data.value,s=document.getElementById('f5-html-theme');if(s&&t){let css=':root{color-scheme:'+(t.appearance==='light'?'light':'dark')+';';for(const key in t.variables)if(` +
    HTML_RENDER_THEME_VARIABLE_PATTERN +
    String.raw`.test(key))css+=key+':'+String(t.variables[key]).replace(` +
    THEME_VALUE_UNSAFE +
    String.raw`,'')+';';s.textContent=css+'}'}}};
    parent.postMessage({f5HtmlRender:__f5Bridge,type:'connect'},'*',[channel.port2]);
    let last='',timer=0,frame=0,backstop=0,ran=-1e9,dirty=true;
    const measure=()=>{cancelAnimationFrame(frame);clearTimeout(backstop);frame=0;backstop=0;ran=performance.now();const height=` +
    HTML_RENDER_MEASURE_SOURCE +
    String.raw`,key=height+','+innerWidth+','+innerHeight,changed=dirty;dirty=false;if(key!==last){last=key;emit('height',{height,viewportWidth:innerWidth,viewportHeight:innerHeight,changed})}};
    const invalidate=()=>{if(timer||frame)return;timer=setTimeout(()=>{timer=0;frame=requestAnimationFrame(measure);backstop=setTimeout(measure,100)},Math.max(0,50-(performance.now()-ran)))};
    const touch=()=>{dirty=true;invalidate()};
    addEventListener('load',touch,true);addEventListener('error',touch,true);addEventListener('resize',invalidate);
    addEventListener('DOMContentLoaded',()=>{const resize=new ResizeObserver(invalidate);resize.observe(root);if(document.body)resize.observe(document.body);mutation=new MutationObserver(touch);mutation.observe(root,{subtree:true,childList:true,characterData:true,attributes:true});document.fonts?.ready.then(touch);document.fonts?.addEventListener('loadingdone',touch);addEventListener('pagehide',()=>{resize.disconnect();mutation.disconnect();clearTimeout(timer);clearTimeout(backstop);cancelAnimationFrame(frame);document.fonts?.removeEventListener('loadingdone',touch);removeEventListener('load',touch,true);removeEventListener('error',touch,true);removeEventListener('resize',invalidate)},{once:true});invalidate()},{once:true});
    document.addEventListener('click',e=>{if(!e.isTrusted)return;const a=e.composedPath().find(n=>n?.matches?.('a[href]'));if(a){prevent(e);try{const u=new URL(a.getAttribute('href'));if(/^https?:$/.test(u.protocol))emit('link',u.href)}catch{}return}const img=e.composedPath().find(n=>n?.tagName==='IMG');if(!img||img.closest('button'))return;setTimeout(()=>{if(e.defaultPrevented)return;const all=[];let index=-1;for(const m of document.images){if(m.closest('a[href],button'))continue;if(m===img)index=all.length;all.push(m)}if(index<0){all.splice(0,all.length,img);index=0}const item=m=>{const src=m.currentSrc||m.src;return src?{src,name:m.alt||m.title||''}:null},first=item(all[index]);if(!first||first.src.length>` +
    HTML_RENDER_GALLERY_MAX_CHARS +
    String.raw`)return;let budget=` +
    HTML_RENDER_GALLERY_MAX_CHARS +
    String.raw`-first.src.length;const before=[],after=[];for(let step=1;before.length+after.length+1<` +
    HTML_RENDER_GALLERY_MAX_IMAGES +
    String.raw`&&(index-step>=0||index+step<all.length);step++){for(const p of [index-step,index+step]){if(p<0||p>=all.length||before.length+after.length+1>=` +
    HTML_RENDER_GALLERY_MAX_IMAGES +
    String.raw`)continue;const v=item(all[p]);if(!v||v.src.length>budget)continue;budget-=v.src.length;(p<index?before:after).push(v)}}const images=[...before.reverse(),first,...after];emit('image',{images,index:before.length})})},true);
    addEventListener('click',e=>{const l=e.isTrusted?e.composedPath()[0]?.closest?.('label,a[href],button,input,select,textarea'):null,c=l?.tagName==='LABEL'?l.control:null;if(!c)return;const f=v=>{removeEventListener('click',f);if(v===e&&!e.defaultPrevented&&document.activeElement!==c)c.focus({preventScroll:true})};addEventListener('click',f);setTimeout(()=>removeEventListener('click',f))},true);
    addEventListener('keydown',e=>{if(!e.isTrusted||read.isComposing(e))return;const key=read.key(e);if(key==='Escape'){prevent(e);emit('escape',null);return}const value={key,code:read.code(e),metaKey:read.metaKey(e),ctrlKey:read.ctrlKey(e),shiftKey:read.shiftKey(e),altKey:read.altKey(e),repeat:read.repeat(e)};if(shortcuts.some(s=>s.key===key.toLowerCase()&&s.metaKey===value.metaKey&&s.ctrlKey===value.ctrlKey&&s.shiftKey===value.shiftKey&&s.altKey===value.altKey)){prevent(e);emit('keydown',value)}},true);
    const movable=(s,x,y)=>(y<0&&s.scrollTop>0)||(y>0&&s.scrollTop+s.clientHeight<s.scrollHeight-1)||(x<0&&s.scrollLeft>0)||(x>0&&s.scrollLeft+s.clientWidth<s.scrollWidth-1);
    const box=(e,x,y)=>{for(const n of e.composedPath()){if(n===root||n===document.body)return false;if(!(n instanceof Element)||(n.scrollHeight<=n.clientHeight&&n.scrollWidth<=n.clientWidth))continue;const c=getComputedStyle(n);if(movable(n,/auto|scroll/.test(c.overflowX)?x:0,/auto|scroll/.test(c.overflowY)?y:0))return true}return false};
    addEventListener('wheel',e=>{if(!e.isTrusted||e.ctrlKey)return;const x=e.deltaX,y=e.deltaY;if(box(e,x,y)){if(y<0)emit('wheel',{x:0,y,mode:e.deltaMode,inside:true});return}if(inner&&movable(document.scrollingElement||root,x,y))return;prevent(e);emit('wheel',{x,y,mode:e.deltaMode})},{passive:false});
  })();`;
  const base =
    "html{box-sizing:border-box;padding:8px;background:var(--background);color:var(--foreground);font-family:var(--font-sans,system-ui,sans-serif);font-size:14px;line-height:1.5;overflow:" +
    (options.scrollable ? "auto" : "hidden") +
    "}" +
    "body{margin:0}" +
    "code,kbd,pre,samp{font-family:var(--font-mono,ui-monospace,monospace)}" +
    ":focus-visible{outline:2px solid var(--ring)!important;outline-offset:-2px!important}" +
    "img:not(a img,button img){cursor:zoom-in}" +
    "img,svg,video{max-width:100%}";
  return `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${htmlRenderCsp(options.allowRemoteContent)}"><meta name="referrer" content="no-referrer">${options.viewport ? '<meta name="viewport" content="width=device-width,initial-scale=1">' : ""}<style id="f5-html-theme">:root{color-scheme:${theme.appearance};${variables}}</style><style>${base}</style><script>${script}</script></head><body>${html}</body></html>`;
}
