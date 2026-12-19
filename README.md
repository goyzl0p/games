<div align="center">

<img src="assets/hero.svg" width="100%" alt="Games">

[![Open](https://img.shields.io/badge/open-games-C8654D?style=for-the-badge)](https://goyzl0p.github.io/games/)

</div>

| | Game | What it does |
|:---:|:---|:---|
| 🐊 | [Crocodile](https://goyzl0p.github.io/games/crocodile/) | Draw and guess with friends in real time |
| 🗣️ | [Associations 2 on 2](https://goyzl0p.github.io/games/associations/) | Give clues and guess words in two teams |
| 🧭 | [Triviador](https://goyzl0p.github.io/games/triviador/) | Quiz battles and capture territories on a map |

<div align="center">
<sub>Static · RU · GitHub Pages</sub>
</div>

## Publish

The repository root is the site root. GitHub Pages serves these paths:

- Main page: `https://goyzl0p.github.io/games/`
- Crocodile: `https://goyzl0p.github.io/games/crocodile/`

1. Push the `main` branch to `git@github.com:goyzl0p/games.git`.
2. Open **Settings → Pages**.
3. Set **Source** to **Deploy from a branch**, branch **main**, folder **/ (root)**.

Each game is a folder with its own `index.html`. All links inside a game are relative, so the folder works at any path.

The shared design tokens and theme switch live in `shared/theme.css` and `shared/theme.js`. Games use only the Russian interface and keep the light and dark theme.

## Supabase for many games

All games share one Supabase project. The URL and publishable key live in `shared/supabase.js`. Each game imports `createSupabase()` from that file.

Use one Realtime channel prefix per game. Crocodile uses `crocodile:<room-code>`. A new game must use its own prefix, for example `alias:<room-code>`, so rooms from different games never mix.

Games that use only Broadcast and Presence need no database tables and no Row Level Security policies. The publishable key is public and safe in a static site. Never put a `service_role` key in the repository.

To add a game:

1. Create a folder at the repository root, for example `alias/`.
2. Add `index.html` and the game files to that folder.
3. Import `../shared/supabase.js` in the game.
4. Use a new channel prefix for the game rooms.
5. Add a row to the table in the root `index.html` and to this README.

If a game needs saved data, add Postgres tables in Supabase and enable Row Level Security with policies for that game. Do not share tables between games.
