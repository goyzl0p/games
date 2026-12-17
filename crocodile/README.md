# Crocodile

A draw-and-guess game for friends. Static on GitHub Pages, multiplayer over Supabase Realtime, no database.

[Open Crocodile](https://goyzl0p.github.io/games/crocodile/) · [All games](https://goyzl0p.github.io/games/)

## What is inside

- Rooms by link, up to 99 rounds.
- The host runs the timer and words; the role passes on leave.
- Real-time drawing, chat and scores.
- Rounds of 60/90/120 seconds, topic choice.

## Quick start

All games in this repository share one Supabase project. The keys live in `../shared/supabase.js`.

1. Run locally from the repository root: `python3 -m http.server 8000`.
2. Open `http://localhost:8000/crocodile/` in two tabs.
3. Create a room and send the link.

To use your own Supabase project, create it on [supabase.com](https://supabase.com), then replace **Project URL** and **anon public** in `../shared/supabase.js`.

## Publish

1. Push the repository to GitHub.
2. Open **Settings → Pages**.
3. Source: **Deploy from a branch**, branch **main**, folder **/ (root)**.
4. The game is at `https://goyzl0p.github.io/games/crocodile/`.
5. Room link: `.../crocodile/?room=ABC12`.

All paths are relative, so the site works in a repository subfolder.

## Round rules

- The drawer picks one of three words. After 10 seconds the word is picked automatically.
- The others see a mask. Random letters open at 20 and 10 seconds before the end.
- Answers ignore case, extra spaces, and `ё` is treated as `е`.
- A close answer gets a private hint: “Very close”.
- Both the guesser and the drawer score. Faster answers score more.
- Players who guessed can use the chat; only the drawer and the guessers see it.
- When everyone guesses or time runs out, the word is shown. The next turn starts after 4 seconds.

## Tools

- Brush: 15 colours and any other colour.
- Three line widths, eraser, fill.
- Undo and Clear are visible to all players.
- Only the current drawer sees the tool panel.

## For developers

<details>
<summary>Files and networking</summary>

- `index.html`, `style.css`, `app.js`, `host.js`, `net.js`, `board.js`, `words.js`.
- `../shared/supabase.js` holds the shared Supabase URL, key and client.
- `host.js` runs the rules and timers on the host. `net.js` wraps Supabase Realtime.
- Drawing uses 0..1 coordinates, so it looks the same on a phone and a monitor.
- Points are batched every 50 ms. Fill sends a point and a colour; each client fills the area.
- Stroke history lives in memory. A new player asks the drawer for it.
- No tables, SQL or RLS: only Broadcast and Presence.
- The `anon` key is public. Never put `service_role` in the client.

</details>

## Limits

- A room is protected by its code only: anyone with the link can join.
- The word can be inspected in devtools. This is a game for friends.
- The free Supabase plan limits connections and monthly messages.
