# Roman Empire Trade & Travel Game

A small browser game/map set in the Roman world:

- Explore cities on a map (SVG + D3)
- Create a character, choose a starting city, and travel between cities
- Trade goods (money + inventory)
- Random road events can trigger during travel

Everything runs locally (no build step). You start a tiny Python server and open the site in your browser.

## Quick start

1. Install **Python 3.10+**
2. In this folder, run:

```powershell
python server.py
```

3. Open:

`http://127.0.0.1:8000/`

## Requirements

- **Python 3.10+**
- A modern browser (Chrome / Edge / Firefox)
- No extra Python packages required

## Installation

### Option A: Download ZIP

1. Download the repository ZIP from GitHub and extract it.
2. Open a terminal in the extracted folder.

### Option B: Clone with Git

```powershell
git clone <YOUR_REPO_URL_HERE>
cd roman_empire_game
```

## Run locally

From the project folder:

```powershell
python server.py
```

Then open:

`http://127.0.0.1:8000/`

If port 8000 is busy, stop the other process using it, then re-run.

## How to play

### Basic controls

- **Click a city**: opens the city detail panel (goods, prices, population when present)
- **Create Character**: gives you starting money and enables travel/trading rules
- **Choose starting location**: after creating a character, click a city once to set it

### Travel

1. Turn on **Travel mode**
2. Click a destination city to travel there (route is computed on the road network)
3. While traveling, time advances and **road events** can trigger mid-route

If you cancel travel mid-way, the game snaps you to the nearest road-connected city to your current travel position.

### Trading

- When you are in a city (your character is stationed there), the city panel shows **Buy** / **Sell** buttons.
- Inventory and money are shown in the top bar.

### Good search

- “Cheapest city for good” input: shows the cheapest city for that good
- “Most expensive city for good” input: shows the most expensive city for that good

## Project structure

- `index.html`  
  UI layout and script includes

- `style.css`  
  Styling for the map, UI panels, travel overlay, etc.

- `main_orbis.js`  
  Game logic (map render, travel routing, road events, trading UI)

- `server.py`  
  Local server that serves the static files + JSON APIs:
  - `/api/cities` (built from CSV)
  - `/api/roads` (fetched/cached)
  - `/api/empire` (fetched/cached)

- `cities_with_goods.csv`  
  Cities and their goods (including base prices).

- `cities_with_population.csv`  
  Optional population data merged by city `id`.

- `road_events.json`  
  Road-event pool and effects.

## Data sources (high-level)

This project proxies some datasets via `server.py`:

- Roads: ORBIS v2 TopoJSON
- Empire border: Roman empire extent GeoJSON (AD 117)

Exact source URLs are in `server.py`.

## Utility scripts (optional)

- `scripts/update_population_estimates.py`  
  Regenerates population estimates from the goods dataset.

- `scripts/name_anonymous_sites.py`  
  Renames anonymous upstream nodes to readable local names.

## Troubleshooting

### “Connection refused” / page doesn’t load

- Make sure you started the server with `python server.py`
- Make sure you open the site at `http://127.0.0.1:8000/` (not by double-clicking `index.html`)

### Port 8000 already in use

- Close the other server using port 8000 and run again.

### Keyboard doesn’t respond / clicks feel odd

- Click once on the map area to ensure the browser window has focus.

## License

If you plan to publish this on GitHub, add a `LICENSE` file (MIT is common) and make sure the upstream dataset licenses are compatible with redistribution.
