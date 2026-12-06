# Bandle(a)

A song-guessing game that runs entirely in the browser, with two ways to play:

- **Layers.** Each song starts as drums alone; add bass, instruments and vocals one layer at a time and name the track from as few layers as you can. A song is worth 10,000 points, minus 2,000 for every layer you add.
- **Snippets.** You hear the first tenth of a second of the clip and unlock longer pieces as you need them: press the button for the next step (0.5s, 1s, 2s, 4s, 8s, 15s, the whole clip), or drag along the waveform to unlock any length, with the points it costs shown as you drag. A song is worth 10,000 points from the first snippet, sliding down to 3,000 for the whole clip. Songs wait for you to press play (or Space in the empty guess box). There is no model to download, so it starts instantly and is the default on phones and devices without a usable GPU.

In both, a run is 5 songs, a wrong guess costs 500 and giving up scores 0.

- On the start screen, pick the game, then either a **theme** (a ready-made pool: 2020s Underground Rap, 2010s EDM, 2000s Throwbacks, 2010s Pop, 2010s Rap, 2020s Rap, Desi, or the red bedroom-R&B 👅 Freak mode) or your own mix of genres, artists, release years and "hits only". Artists are listed in sections (Rap, Underground Rap, R&B, Pop, EDM & House, Desi) that fold open, each showing how many of its artists are on, with its own all/none; searching opens the sections with matches. Switch to List for every artist A to Z in one scrolling box, with a tick, their section and their song count. A theme lists its artists, and you can switch any of them off for that theme alone. Desi artists are also in the regular artist list (switched off at first, so turn on the ones you want) and have their own Desi genre chip. Desi mode always wears the Desi look (marigold and rani pink, a rangoli background and a marigold garland along the top), which you can also pick under Look for any game; Freak and Akul keep their own red. Pick a colour scheme too (Dark, Mono, Vivid, Ocean, Sunset, Forest, Midnight, the animated Faraz, or Desi). A secret code in the ⋯ menu unlocks Akul mode.
- In the game, type your guess in the panel beside the waveforms (results show each song's release year). The result list stays open while you do other things, and a wrong pick is struck out in it; clear the box or press Escape to close it. On a phone the list folds away when you tap elsewhere and comes back when you tap the box. Click a layer's name to mute it, click or drag on the waveform to seek, press ⏮ to jump back to the start, turn on 🔁 to loop the clip, and click an artist in the side list to browse their songs. A correct guess gets confetti (emoji confetti in Freak and Akul modes). Revealed songs link to Apple Music or Deezer, and to a Spotify search for the track.
- Songs use the explicit (uncensored) recording wherever one exists.
- Songs don't repeat: the browser remembers what you've heard and only deals unheard songs until a pool is used up (the start screen can reset this). Best scores are kept per mode and per game.
- The first song of a run is fetched (and, in Layers, split) while you are still on the start or results screen, so Start usually plays straight away.
- The stats page (chart icon, top right) shows your daily streak, longest streak, best and average runs, songs guessed, which layer you usually get songs on, a 4-week activity grid, your last 20 runs, top artists and recent runs. Stats live in this browser only.
- The site asks for a password first. This is a light lock only: GitHub Pages serves every file publicly, so anyone reading the code can get past it. Only a SHA-256 hash of the password is in the page.

## How it works

There is no backend and no audio in this repository.

1. `songs.js` holds each song's title, artist credits, year, genre, artwork link and 30-second preview link from Apple's public [iTunes Search API](https://performance-partners.apple.com/search-api), plus a popularity rank from Deezer's public search that decides what counts as a hit. Songs Apple has no preview for come from Deezer instead; their preview links expire, so the page asks Deezer for a fresh one each time.
2. The page streams that preview from Apple. Snippets plays it as it is. Layers splits it into drums, bass, instruments and vocals in a background worker (`worker.js`), using the [Demucs](https://github.com/facebookresearch/demucs) model through [demucs-web](https://github.com/timcsy/demucs-web) and [ONNX Runtime Web](https://onnxruntime.ai/). Running it off the main thread keeps the page and the playhead smooth while upcoming songs are prepared.
3. The model (about 180 MB) is downloaded from Hugging Face the first time Layers is picked and cached by the browser.

The model takes 7.8 seconds of audio per pass. `worker.js` covers a 30-second preview in 4 evenly spaced passes that cross-fade where they meet (the library's own loop takes 6), starts the next pass while the previous one's output is being processed, and turns the model's spectrogram output back into audio with its own inverse FFT. Together that roughly halves the time per song.

Splitting a song takes a few seconds with WebGPU (current Chrome, Edge or Safari). Without WebGPU, or on a phone whose GPU can't hold the model, it falls back to the CPU: it still works, but each song takes longer, and the start screen says so. To stay within phone memory, the game only prepares the current song and the next one, and if a phone resets its GPU (for example after switching apps) the model is rebuilt and the song retried.

## Install it on a phone

The site is an installable web app. On a phone the start screen offers to put it on the home screen: an Install button on Android, or on iPhone, Share → Add to Home Screen. Installed, it opens full screen with its own icon, opens without a connection, and asks the phone to keep its storage. On iPhone that matters: Safari clears a site's saved data after 7 days without a visit, but a home-screen app keeps it. An iPhone home-screen app has its own storage, so stats from Safari don't carry over, and the Layers model is downloaded again the first time it's used.

`sw.js` (the service worker) fetches the page fresh whenever there is a connection, so a new version shows on the next launch. It serves the song list, worker and audio-engine scripts from its cache and refreshes them in the background. It never stores song previews or artwork; the model stays in the cache `worker.js` already keeps.

## Run it locally

Any static file server works:

```bash
python3 -m http.server 8173
```

Then open http://localhost:8173/.

## Put it on GitHub Pages

The site is plain static files with relative paths, so it works from a repository subpath as-is.

1. Push this folder to a GitHub repository.
2. In the repository, open Settings → Pages, set the source to "Deploy from a branch", and choose `main` and `/ (root)`.

To embed it in another site, copy `index.html`, `worker.js`, `songs.js`, `sw.js`, `manifest.webmanifest` and `icons/` into any folder that is served over HTTPS.

## Change the songs

Edit `songs.txt` (one `Artist - Title` per line; add `#freak`, `#desi` or `#akul` to put a song in those modes), then rebuild `songs.js`:

```bash
python3 build_songs.py
```

The script only looks up songs that are not already in `songs.js`, and lists any it could not find a preview for. A new artist name gets its own chip on the start screen automatically. Apple allows about 20 searches a minute, so a few hundred new songs take a while.

Themes are the `PACKS` list near the top of the script in `index.html`. A theme is either a tag (`#desi`) or a span of years narrowed to some artists and/or genres, so adding one is a single line.

## Files

| File | Purpose |
| --- | --- |
| `index.html` | The whole game: markup, styles and script |
| `worker.js` | Runs the stem-separation model in a background thread |
| `songs.js` | Generated song pool |
| `songs.txt` | The song list you edit |
| `build_songs.py` | Rebuilds `songs.js` from `songs.txt` (Python 3, needs `curl`) |
| `sw.js` | Service worker: offline launch and caching for the installed app |
| `manifest.webmanifest`, `icons/` | App name, colours and home-screen icons |

## A note on the music

Song previews and artwork are streamed from Apple and Deezer and remain the property of their rights holders; this project stores and redistributes none of it. Both provide previews for promoting their catalogues, so if you host this publicly, check that your use fits their terms and keep the "Listen on Apple Music" / "Listen on Deezer" links in place.
