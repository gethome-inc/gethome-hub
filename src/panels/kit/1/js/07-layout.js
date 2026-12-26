// @ts-check
/// <reference path="./types.d.ts" />
/*
 * How a panel's parts stand: rows, grids, tiles and headed sections. Most of it
 * is CSS; what is here is the little a stylesheet cannot do.
 */

/** A row whose children share its width. `align`, `gap`, `fit`, `spread`, `keep`. */
class GhRow extends HTMLElement {}

/** Things one over the other, closer than the panel's own. */
class GhStack extends HTMLElement {}

/** Equal columns: `cols="3"`, and `wide="4"` for how many where there is room. */
class GhGrid extends HTMLElement {
  static observedAttributes = ['cols', 'wide'];
  connectedCallback() {
    this.attributeChangedCallback();
  }
  attributeChangedCallback() {
    this.style.setProperty('--cols', String(clamp(Number(this.getAttribute('cols')) || 2, 1, 6)));
    if (this.hasAttribute('wide')) this.style.setProperty('--wide-cols', String(clamp(Number(this.getAttribute('wide')) || 4, 1, 8)));
  }
}

/** A headed part of a panel: `<gh-section title="Last night" note="22:00–07:00">`. */
class GhSection extends GhElement {
  static reads = ['heading', 'note'];
  build() {
    this.title_ = h('span.gh-label.gh-cut');
    this.note_ = h('span.gh-caption.gh-cut');
    this.prepend(h('div.gh-section-head', null, this.title_, this.note_));
  }
  update() {
    write(this.title_, this.attr('label') || this.attr('heading') || '');
    write(this.note_, this.attr('note') || '');
  }
}

class GhDivider extends HTMLElement {}

/** One of the kit's icons on its own: `<gh-icon name="droplets" size="20">`. */
class GhIcon extends HTMLElement {
  static observedAttributes = ['name', 'size'];
  connectedCallback() {
    this.attributeChangedCallback();
  }
  attributeChangedCallback() {
    this.replaceChildren(icon(this.getAttribute('name'), Number(this.getAttribute('size')) || 18));
  }
}

/**
 * The panel itself. It says when it is ready to be seen, and how tall it is
 * whenever that changes, so the card it stands in fits it.
 */
class GhPanel extends HTMLElement {
  connectedCallback() {
    // A turn after the page is read: the elements inside are told of it after
    // this one, and each builds itself then.
    whenRead(() => setTimeout(() => {
      if (!this.isConnected) return;
      this.setAttribute('data-ready', '');
      stageOf(this);
      if (!can.layout || this.watching) return;
      this.watching = new ResizeObserver(() => this.measure());
      this.watching.observe(this);
      this.measure();
    }));
  }
  disconnectedCallback() {
    if (this.watching) this.watching.disconnect();
    this.watching = undefined;
  }
  measure() {
    const height = Math.ceil(this.getBoundingClientRect().height);
    if (!host || height === this.said || height < 1) return;
    this.said = height;
    host.layout({ height });
  }
}
