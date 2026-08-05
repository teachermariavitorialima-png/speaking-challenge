# English Speaking Practice

A calm, premium web app for timed English speaking practice. Students pick a CEFR level and category, get a randomly selected speaking prompt, prepare against a countdown, then speak until time runs out.

Built with plain HTML, CSS, and JavaScript — no frameworks, no build step, no server required.

## Files

```
index.html    Markup for all five screens (Home, Settings, Topic, Speaking, Final)
style.css     Design system: CSS variables, light/dark themes, responsive layout
script.js     App logic: timer engine, screen manager, topic loading, storage
topics.json   The 30-prompt speaking database (5 prompts × 6 CEFR levels)
README.md     This file
```

## 1. Running it locally

**Option A — just open it.**
Double-click `index.html`, or drag it into a browser tab. The app is designed to work this way: if your browser blocks `fetch()` on local files (some do, for security reasons), `script.js` automatically falls back to an identical, embedded copy of the topic data, so nothing breaks.

**Option B — a local server (recommended for editing).**
This guarantees `topics.json` loads the normal way and matches exactly how GitHub Pages will behave. From the project folder:

```bash
python3 -m http.server 8000
```

Then open `http://localhost:8000` in your browser.

## 2. Publishing for free on GitHub Pages

1. Create a new GitHub repository (e.g. `speaking-practice`).
2. Upload all five files (`index.html`, `style.css`, `script.js`, `topics.json`, `README.md`) to the repository root — no subfolders needed.
3. In the repository, go to **Settings → Pages**.
4. Under **Build and deployment**, set **Source** to `Deploy from a branch`, choose the `main` branch and `/ (root)` folder, then **Save**.
5. Wait a minute or two, then visit the URL GitHub gives you (usually `https://your-username.github.io/speaking-practice/`).

No further configuration is needed — everything is static.

## 3. Adding new speaking prompts

Open `topics.json`. Each prompt is an object like this:

```json
{
  "id": 31,
  "level": "B1",
  "category": "Travel",
  "prompt": "Describe a form of transportation you would like to try.",
  "vocabulary": ["board", "route", "fare", "journey", "delay"],
  "sentenceStarters": ["I would like to try...", "It would be exciting because..."],
  "guidingQuestions": ["What form of transport interests you?", "Where would you go?"]
}
```

- `id` — any unique number (keep counting up from the highest existing id).
- `level` — one of `A1`, `A2`, `B1`, `B2`, `C1`, `C2`.
- `category` — one of the categories listed below (see section 4 if you want new ones).
- `vocabulary`, `sentenceStarters`, `guidingQuestions` — arrays of short strings; any length works, 3–8 items reads best.

Add your new object inside the square brackets, separated by a comma from the entry before it. Save the file — no other changes are needed. **If you add prompts, also add the same objects to the `window.TOPICS_FALLBACK` array at the bottom of `script.js`**, so the app still works if it's ever opened without a local server.

## 4. Editing categories

Categories are defined in two places, which must stay in sync:

1. **`index.html`** — inside `<div class="chip-grid" id="categoryGroup">`, each category is a button:
   ```html
   <button type="button" class="chip" data-value="Travel">Travel</button>
   ```
   Add, remove, or rename these buttons to change what appears in Settings.

2. **`topics.json`** — make sure every prompt's `category` value exactly matches one of the button labels above (case-sensitive).

## 5. Changing timer durations

Preparation and speaking time options are also chip buttons in `index.html`, storing seconds in `data-value`:

```html
<!-- Preparation Time -->
<button type="button" class="chip" data-value="120">2 min</button>

<!-- Speaking Time -->
<button type="button" class="chip" data-value="60">1 min</button>
```

To add a new option (e.g. 15 minutes prep), add:
```html
<button type="button" class="chip" data-value="900">15 min</button>
```
No JavaScript changes are required — the timer reads whichever value is selected.

## 6. Files to edit for future customizations

| Want to change...                          | Edit this file      |
|---------------------------------------------|----------------------|
| Colors, fonts, spacing, light/dark theme     | `style.css`          |
| Screen text, buttons, form options           | `index.html`         |
| Timer behavior, screen flow, app logic       | `script.js`          |
| Speaking prompts, vocabulary, questions      | `topics.json`        |

## Architecture notes (for future features)

The JavaScript is split into independent modules so new functionality can be added without rewriting existing code:

- **`Storage`** — all `localStorage` reads/writes. Add new keys here for student profiles, progress history, etc.
- **`Sound`** — generates notification tones with the Web Audio API (no audio files to manage). Swap in recorded clips later if desired.
- **`Timer`** — a timestamp-based countdown engine, independent of the UI. Reuse it for any future timed feature (e.g. a recording countdown).
- **`Topics`** — loads and queries the prompt database. Point this at a real API later (e.g. a larger cloud-hosted prompt bank) by changing only the `load()` method.
- **`Screens`** — switches between screens and updates the step indicator. Add new screens (e.g. a teacher dashboard) by adding a `<section class="screen">` and extending `Screens.order`.
- **`App`** — owns session state (`settings`, `currentTopic`) and wires the modules together. This is the natural place to add student profile IDs, recording state, or sync status once those features are built.

Nothing here assumes a single-student, offline-only, unauthenticated flow — those are just the current defaults — so adding accounts, cloud sync, or a teacher dashboard later means adding new modules alongside the existing ones, not restructuring them.

## Tested compatibility

- **Primary target:** Safari on iPad (10th generation), portrait and landscape.
- Also verified for layout and touch-target size in Chrome, Edge, and desktop Safari.
- Timer uses timestamp-based calculation (not simple interval countdown), so it stays accurate across screen rotation, tab backgrounding, and slow devices.
