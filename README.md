<p align="center"><img src="icons/icon-192.png" width="96" alt="GutLog icon"></p>

<h1 align="center">GutLog</h1>
<p align="center">A gentle food and symptom diary for people with IBS. It finds <i>your</i> triggers, not generic ones.</p>

---

## What it does

| | Feature | How it works |
|---|---|---|
| 🍚 | **3-second logging** | Meals (with trigger tags), symptoms (1–10), Bristol stool type, stress and sleep, period start. "Same as last time" logs a repeat meal in one tap. |
| 📷 | **Snap a plate** | Take a photo. GutLog names the dish and tags likely triggers. |
| 🎙️ | **Just say it** | "Had milk tea at 3, now bloated, maybe a 6" becomes a meal entry plus a symptom entry. |
| ☀️ | **Gut weather** | A forecast for the next few hours, based on what you ate recently, stress, sleep and cycle phase, compared with your own history. |
| 📊 | **Trigger analysis** | For each food type: how much more likely a symptom of 4/10 or worse is within 8 hours of eating it, versus meals without it (a lift ratio). Small samples are flagged. |
| 🧪 | **7-day food trial** | Pick one suspect, avoid it for a week, and compare your worst daily symptom with the week before. |
| 🌸 | **Cycle tracking** | Average symptom severity in each cycle phase (menstrual, follicular, ovulation, luteal). |
| 🍽️ | **Eat out** | Paste or photograph a menu. Each dish gets a SAFE / CAREFUL / RISKY stamp from *your* data, plus what to ask the waiter. |
| 🤝 | **Together board** | Share your top 3 triggers and one tip anonymously, and see what's common across the community. |
| 📋 | **Doctor report** | A 14-day summary to copy into a message for your doctor or dietitian. |

Your diary stays on your device, in the browser's local storage. There's no account. Only what you choose to share appears on the Together board.

## How it's built

```
index.html            the whole app: UI, analysis, offline-capable (single file, no framework)
sw.js                 offline cache
manifest.webmanifest  "Add to Home Screen" support
icons/                app icons
server/               optional Cloudflare Worker: smart features + community board
```

The app always works on its own. Smart features switch on step by step:

1. **GutLog server configured** (`API_BASE` in `index.html`): photo and menu reading and voice sorting go through Claude on your Worker; the community board is stored in Cloudflare KV.
2. **No server**: dish tags come from a built-in keyword dictionary, voice uses the browser's speech recognition (Chrome, Safari), and the board shows as offline.

The server owns its prompts, accepts only three fixed tasks, checks the request origin and limits each IP per day, so it can't be used as an open AI proxy.

## Deploy

### 1. The app (GitHub Pages)

1. Create a repository and upload everything except `server/node_modules`.
2. Go to **Settings → Pages → Build and deployment**, choose **Deploy from a branch**, then `main` / root.
3. Open `https://<your-username>.github.io/<repo>/`.
4. On iPhone: open it in Safari, tap **Share → Add to Home Screen**.

### 2. The server (optional, for smart features and the board)

You need a free [Cloudflare](https://dash.cloudflare.com/sign-up) account and an [Anthropic API key](https://console.anthropic.com/).

```bash
cd server
npm install
npx wrangler login
npx wrangler kv namespace create BOARD        # paste the printed id into wrangler.toml
npx wrangler secret put ANTHROPIC_API_KEY     # paste your key when asked
```

Edit `wrangler.toml` and set `ALLOWED_ORIGINS` to your Pages address, for example `https://<your-username>.github.io`. Then:

```bash
npx wrangler deploy
```

Copy the Worker URL it prints (`https://gutlog-api.<you>.workers.dev`) into `API_BASE` near the top of the script in `index.html`. Once the `ANTHROPIC_API_KEY` secret is set, also set `SERVER_AI` to `true`. Then push. With `SERVER_AI` off, the board uses the server and the smart features use the built-in fallbacks.

**Cost control:** `DAILY_AI_LIMIT` in `wrangler.toml` caps smart requests per visitor per day (default 40). Also set a monthly spend limit in the Anthropic Console.

## Notes

- GutLog is a self-tracking tool, not a medical device. Patterns it shows are hints to discuss with a clinician, not a diagnosis.
- Trigger categories follow common IBS guidance (including the low-FODMAP framework).
