# Making a panel

A panel is a card for one device, or for a few things in a home that belong together. Somebody opens it to learn one thing or to do one thing. Decide which before writing anything, and give it the room.

## What it is made of

A panel is markup: the kit's elements, in the order they are read. No `<html>`, no `<head>`; the page, the colours, the type and the padding are there already.

```html
<gh-row>
  <gh-stat signal="temperature" trend="1h"></gh-stat>
  <gh-stat signal="humidity" trend="1h"></gh-stat>
</gh-row>
<gh-chart signal="temperature" label="" ranges="6h,24h,7d" range="24h"></gh-chart>
```

An element that has a `signal` reads the device, keeps itself current, and sets it when it is a control. Units, ranges and commands are the element's business: `level` is per cent, `temperature` is degrees, a blind's `position` is how open it is. A device's own fields are `custom.<id>`.

**The kit first, your own drawing where it earns its place.** When the thing has a shape nobody has drawn — a blind in its window, a tank with two chambers, a bed with two halves — draw it: a `<style>`, an SVG, a `<script>`. Keep the kit for the rest, and make what you draw look as though it came with it: the same tokens, the same radii, the same type.

## How it should look

- **One number leads.** `gh-head` or `gh-stat`, large, with what it is under it. Two at most. Everything else is smaller, or is not there.
- **Say what it means.** Raw readings puzzle people. "A little stuffy. **Open a window** for ten minutes." is worth more than three charts. One sentence, in plain words, with the few that matter in `<b>`.
- **Four or five things in all.** A panel is not a dashboard. If it wants a sixth, take the weakest out.
- **Colour is data.** Ink is what is read. A hue (`warm sun sky fresh violet`) says what is measured. `good`, `warning` and `critical` are only for how it is doing, and are worked out from ranges: `warning="900..1400"`. Never colour a thing to decorate it.
- **One thing to press.** The first `gh-button` is ink; any other is `quiet`. What must not happen by accident takes `hold`.
- **The foot of a card** is a good place for the small facts: `<gh-tile inset>` with a row in it.
- **Words are short.** A label is one or two words, a button is a verb. No exclamation marks, no emoji, no name of the device where the card already has it.
- **It has no background of its own** and no title bar: the card is the app's, and so is its name over it. A `ground` is for one headline on a page, never for an instrument.

## Every size

The same panel stands in half a phone (170 points), across a phone (350), in a chat, on a tablet and in a desktop app (700). The kit's elements know how; what you draw has to as well.

- Widths in per cent, `flex` and `grid`. Never a fixed width over 280 points.
- Ask the panel, not the screen: `@container panel (max-width: 229px) { … }` and `(min-width: 520px)`.
- Height is what the content needs. No `100vh`, no `position: fixed`, no scrolling inside.
- Light and dark both, which the tokens give for nothing: `var(--gh-text)`, `var(--gh-tile)`, `var(--gh-warm)`. A colour of your own is only for a picture of something that has one, such as sky.

## Scripts

`gh` is there before your script runs.

```js
gh.watch('co2', ({ value, text }) => { … })              // now, and whenever it changes
gh.watch(['power', 'on'], (power, on) => { … })
gh.set('level', 40)                                      // ask for a value
gh.run('Good night')                                     // press one of the home's scenes
gh.history('temperature', '24h')                         // → [{ t, v, low, high }]
gh.format('power', 1240)  gh.time(Date.now())            // "1.24 kW", "19:30"
gh.haptic('tap')                                         // tap select success warning
gh.data  gh.save({ target: 80 })                         // a little memory, the whole home's
gh.icon('leaf', 20)                                      // an SVG
element.value = 12                                       // hand any reading a value
chart.data = [{ x: 'Mon', y: 3.1 }]                      // or { t: <ms>, y }
element.addEventListener('gh-press', …)                  // a button, a tile, an action
element.addEventListener('gh-change', event => event.detail)
```

- A value is `undefined` until the device has said it. Say so ("Waiting for the first reading"), and never show nought in its place.
- Show what the device says, never what was just pressed: the kit bridges the moment between.
- Nothing is sent while a finger moves; send once, when it lifts.
- There is no network, no storage, no other page: `fetch`, `localStorage` and links out do nothing. `gh.save` keeps a few kilobytes for everybody in the home.
- Put a device's words on the page with `textContent`, never `innerHTML`.
- Under Reduce Motion (`@media (prefers-reduced-motion: reduce)`) nothing you draw should move by itself.

## Before you hand it over

Read it as the person who will open it at seven in the morning. What do they learn in two seconds? What can they do? What is on the card that they would never miss? Take that off.
