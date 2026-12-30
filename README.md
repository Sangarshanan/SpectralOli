# SpectralOli

**Spectral(ஒலி)** is a browser based livecoding environment for reshaping audio loops by treating the spectrogram as an editable two-dimensional canvas.

You drop in an audio loop and write short lines of code to reshape that spectrogram while it's playing. Blur it, rotate it, stretch it, carve a band out of it, chop it into slices and rearrange it. The spectrogram is drawn back on screen in real time, so you can visualise the canvas as you edit.

In my mother tongue Tamil ஒலி (*oli*) means sound and ஒளி (also *oli* with retroflex) means light, this tool exposes sound that you can see and reshape.

You can try it at [spectral-oli.vercel.app](https://spectral-oli.vercel.app/) and here is a [short demo/ performance](https://www.youtube.com/watch?v=_ybAQgm06G4) if you want to hear it before reading any further.

The spectrogram as a canvas idea draws inspirations from many existing projects in different ways, Here are a few: Metasynth, Strudel, SuperCollider, Composers Desktop Project and a whole lot more.

## Making some noise

It opens with an amen break already loaded, so you can start right away. Type this in the track, hit `cmd+enter` (or `ctrl+enter`) and press play:

```js
// chop the loop, stutter a slice and flip the whole thing every 4 cycles
slicep 512
seq("0:8")
  .at("2", stutter(4))
  .every(4, reverse())

// then smear what is left of it
band(100, 5000)
blur(0.8, 0.2)
```

Changes land on the next downbeat, so you can keep editing while it plays. Numbers can also be JavaScript expressions and there is a `time` variable, so things can move on their own:

```js
low(time * 800 % 8000)
```

Everything the language can do is documented [here](https://spectral-oli.vercel.app/getting-started.html).

## Getting loops in

You can upload your own, record one from your mic or search Freesound. Loops are stretched to fit your bpm without changing their pitch, so random loops can play along with each other. If one sounds too fast or too slow, use the ×2 and ÷2 buttons on the track where you can also mute and solo them.

The Freesound search is a map where every bubble is a loop or a pack, and the ones that sound alike sit close together. Hover to listen, click to keep it playing and load the ones you like. You can also color the map by brightness, busyness, tempo or key.

## Running it

This is how you can run it locally

```bash
npm install
npm run dev
```

For the Freesound panel you'll need an API key from [freesound.org](https://freesound.org/apiv2/apply/) in your environment:

```bash
FREESOUND_API_KEY=your_key_here
```

Requests go through a small proxy under `api/` so the key never reaches the browser. Everything else works fine without it.

## License

GPLv3, see [LICENSE](LICENSE).
