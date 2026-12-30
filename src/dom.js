// Central DOM element references — imported by any module that needs them.
export const playBtn        = document.getElementById('playBtn');
export const paletteSelect  = document.getElementById('paletteSelect');
export const clockFill      = document.getElementById('global-clock-fill');
export const dropZone       = document.getElementById('dropZone');
export const fileInput      = document.getElementById('fileInput');
export const trackLanes     = document.getElementById('trackLanes');
export const masterCanvas   = document.getElementById('masterCanvas');
export const masterStack    = document.getElementById('masterStack');
export const trackNavigator = document.getElementById('trackNavigator');
export const navCount       = document.getElementById('navCount');
export const bpmInput       = document.getElementById('bpmInput');
export const beatsInput     = document.getElementById('beatsInput');
export const recordLoopOpenBtn = document.getElementById('recordLoopOpenBtn');
export const recordLoopModal   = document.getElementById('recordLoopModal');
export const recordLoopCloseBtn = document.getElementById('recordLoopCloseBtn');
export const recordBarsSelect = document.getElementById('recordBarsSelect');
export const recordLoopBtn    = document.getElementById('recordLoopBtn');
export const recordLoopStatus = document.getElementById('recordLoopStatus');

export function el(tag, props, ...children) {
    const element = Object.assign(document.createElement(tag), props);
    element.append(...children);
    return element;
}
