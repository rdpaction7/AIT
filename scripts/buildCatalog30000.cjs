const fs = require('fs');
const path = require('path');

const CORE_PATH = path.resolve(__dirname, '..', 'src', 'data', 'popularCatalog5000.json');
const PUBLIC_DIR = path.resolve(__dirname, '..', 'public', 'data');
const OLD_FULL_PATH = path.resolve(PUBLIC_DIR, 'catalog30000.json');
const FULL_PATH = path.resolve(PUBLIC_DIR, 'catalog50000.json');

const TARGET_MOVIES = 30000;
const TARGET_TV = 10000;
const TARGET_ANIME = 10000;

async function fetchWithTimeout(url, opts = {}, timeoutMs = 8000) {
  return fetch(url, {
    ...opts,
    signal: AbortSignal.timeout(timeoutMs),
  });
}

function stripTags(raw) {
  return String(raw || '')
    .replace(/<br\s*\/?>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&quot;/g, '"')
    .replace(/&#039;|&apos;/g, "'")
    .replace(/&amp;/g, '&')
    .replace(/\s+/g, ' ')
    .trim();
}

function capitalizeTag(tag) {
  return String(tag || '')
    .split(/[\s-]+/)
    .filter(Boolean)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase())
    .join(' ');
}

async function fetchFribbMaps() {
  console.log('Fetching Fribb anime-lists cross-ID table...');
  const byAni = new Map();
  const byMal = new Map();
  const res = await fetchWithTimeout(
    'https://raw.githubusercontent.com/Fribb/anime-lists/master/anime-list-mini.json',
    {},
    15000
  );
  if (res.ok) {
    const arr = await res.json();
    for (const row of arr) {
      const ani = Number(row.anilist_id) || 0;
      const mal = Number(row.mal_id) || 0;
      let tmdbId = 0;
      let tmdbType = '';
      if (typeof row.themoviedb_id === 'number') {
        tmdbId = row.themoviedb_id;
        tmdbType = String(row.type || '').toUpperCase() === 'MOVIE' ? 'movie' : 'tv';
      } else if (row.themoviedb_id && typeof row.themoviedb_id === 'object') {
        if (row.themoviedb_id.tv) {
          tmdbId = Number(row.themoviedb_id.tv) || 0;
          tmdbType = 'tv';
        } else if (row.themoviedb_id.movie) {
          tmdbId = Number(row.themoviedb_id.movie) || 0;
          tmdbType = 'movie';
        }
      }
      const imdb = Array.isArray(row.imdb_id)
        ? String(row.imdb_id[0] || '')
        : typeof row.imdb_id === 'string'
        ? row.imdb_id
        : '';
      const entry = { ani, mal, tmdbId, tmdbType, imdb };
      if (ani) byAni.set(ani, entry);
      if (mal) byMal.set(mal, entry);
    }
    console.log(`Loaded Fribb cross-IDs: ${byAni.size} AniList, ${byMal.size} MAL.`);
  }
  return { byAni, byMal };
}

async function expandAnimeFast(seedAnime, fribb) {
  const seenAni = new Set();
  const seenMal = new Set();
  const seenTitle = new Set();
  const usedAnimeIds = new Set();
  const anime = [];

  for (const a of seedAnime) {
    const ani = Number(a.anilistId) || 0;
    const f = ani ? fribb.byAni.get(ani) : null;
    const mal = Number(a.malId || f?.mal) || 0;
    const title = String(a.title || '').trim();
    if (!title || (ani && seenAni.has(ani)) || (mal && seenMal.has(mal))) continue;
    if (ani) seenAni.add(ani);
    if (mal) seenMal.add(mal);
    seenTitle.add(title.toLowerCase());
    if (a.id) usedAnimeIds.add(a.id);
    anime.push({ ...a, ...(mal ? { malId: mal } : {}) });
  }

  console.log(`Seed anime: ${anime.length}/${TARGET_ANIME}`);
  if (anime.length >= TARGET_ANIME) return anime.slice(0, TARGET_ANIME);

  console.log('Downloading manami anime-offline-database...');
  const res = await fetchWithTimeout(
    'https://github.com/manami-project/anime-offline-database/releases/latest/download/anime-offline-database-minified.json',
    {},
    25000
  );
  if (!res.ok) throw new Error(`Manami download failed: HTTP ${res.status}`);
  const db = await res.json();
  const entries = Array.isArray(db?.data) ? db.data : [];
  console.log(`Manami loaded ${entries.length} anime records.`);

  // Sort by highest rating & TV/Movie format with anilist/mal links first
  const ranked = entries
    .map((e) => {
      let aniId = 0;
      let malId = 0;
      if (Array.isArray(e.sources)) {
        for (const s of e.sources) {
          if (typeof s !== 'string') continue;
          const aniMatch = s.match(/anilist\.co\/anime\/(\d+)/i);
          if (aniMatch) aniId = Number(aniMatch[1]) || 0;
          const malMatch = s.match(/myanimelist\.net\/anime\/(\d+)/i);
          if (malMatch) malId = Number(malMatch[1]) || 0;
        }
      }
      const score = Number(e?.score?.arithmeticMean || e?.score?.median || 0);
      const typeBoost = e.type === 'TV' ? 2 : e.type === 'MOVIE' ? 1.5 : 0.5;
      return { raw: e, aniId, malId, rankScore: (aniId ? 5 : 0) + (malId ? 5 : 0) + typeBoost + score };
    })
    .filter((x) => x.aniId || x.malId)
    .sort((a, b) => b.rankScore - a.rankScore);

  const STANDARD_ANIME_GENRES = new Set([
    'action', 'adventure', 'comedy', 'drama', 'fantasy', 'horror', 'mystery',
    'romance', 'sci-fi', 'sports', 'supernatural', 'thriller', 'slice of life',
    'mecha', 'isekai', 'psychological', 'music', 'mahou shoujo'
  ]);

  for (const item of ranked) {
    if (anime.length >= TARGET_ANIME) break;
    const e = item.raw;
    const title = String(e.title || '').trim();
    if (!title) continue;
    if (
      (item.aniId && seenAni.has(item.aniId)) ||
      (item.malId && seenMal.has(item.malId)) ||
      seenTitle.has(title.toLowerCase())
    ) {
      continue;
    }

    const cross =
      (item.aniId ? fribb.byAni.get(item.aniId) : null) ||
      (item.malId ? fribb.byMal.get(item.malId) : null);

    const isMovie = e.type === 'MOVIE';
    const tmdbId = cross?.tmdbId || null;
    const tmdbMediaType = cross?.tmdbType || (isMovie ? 'movie' : 'tv');
    const imdbId = cross?.imdb || null;

    if (item.aniId) seenAni.add(item.aniId);
    if (item.malId) seenMal.add(item.malId);
    seenTitle.add(title.toLowerCase());

    const rawTags = Array.isArray(e.tags) ? e.tags : [];
    const genres = rawTags
      .filter((t) => STANDARD_ANIME_GENRES.has(String(t).toLowerCase()))
      .map(capitalizeTag)
      .slice(0, 4);
    if (genres.length === 0) genres.push('Anime');

    let durationSeconds = isMovie ? 5400 : 1440;
    if (e.duration && typeof e.duration.value === 'number' && e.duration.value > 0) {
      durationSeconds =
        e.duration.unit === 'MINUTES' ? e.duration.value * 60 : e.duration.value;
    }

    const year = typeof e?.animeSeason?.year === 'number' ? e.animeSeason.year : null;
    const studio = Array.isArray(e.studios) && e.studios[0] ? capitalizeTag(e.studios[0]) : 'Anime Studio';

    const baseId = tmdbId
      ? `u_an_${tmdbMediaType}_${tmdbId}`
      : item.aniId
      ? `u_an_al_${item.aniId}`
      : `u_an_mal_${item.malId}`;
    let uniqueId = baseId;
    if (usedAnimeIds.has(uniqueId)) {
      uniqueId =
        item.aniId && !usedAnimeIds.has(`u_an_al_${item.aniId}`)
          ? `u_an_al_${item.aniId}`
          : item.malId && !usedAnimeIds.has(`u_an_mal_${item.malId}`)
          ? `u_an_mal_${item.malId}`
          : `${baseId}_${anime.length}`;
    }
    usedAnimeIds.add(uniqueId);

    anime.push({
      id: uniqueId,
      tmdbId,
      tmdbMediaType,
      anilistId: item.aniId || cross?.ani || null,
      malId: item.malId || cross?.mal || null,
      imdbId,
      title,
      description: `Watch ${title}${year ? ` (${year})` : ''} in HD with sub & dub streaming.${e.episodes ? ` ${e.episodes} episodes.` : ''}`,
      releaseYear: year,
      posterUrl: e.picture || e.thumbnail || '',
      durationSeconds,
      authorOrCreator: studio,
      genres,
      category: 'anime',
      totalEpisodes: Number(e.episodes) || (isMovie ? 1 : null),
    });
  }

  console.log(`Final anime count: ${anime.length}`);
  return anime.slice(0, TARGET_ANIME);
}

async function fetchCinemetaParallel(type, seedItems, targetCount) {
  const seenTmdb = new Set();
  const seenImdb = new Set();
  const seenTitle = new Set();
  const list = [];

  const category = type === 'series' ? 'tv_show' : 'movie';
  const tmdbMediaType = type === 'series' ? 'tv' : 'movie';

  for (const m of seedItems) {
    const tmdb = Number(m.tmdbId) || 0;
    const imdb = String(m.imdbId || '').trim();
    const t = String(m.title || '').trim();
    if (!t || (tmdb && seenTmdb.has(tmdb)) || (imdb && seenImdb.has(imdb))) continue;
    if (tmdb) seenTmdb.add(tmdb);
    if (imdb) seenImdb.add(imdb);
    seenTitle.add(t.toLowerCase());
    list.push(m);
  }

  console.log(`Seed ${category}: ${list.length}/${targetCount}`);

  const sorts = ['top', 'imdbRating', 'year'];
  const genres = [
    '',
    'Drama',
    'Comedy',
    'Action',
    'Thriller',
    'Horror',
    'Romance',
    'Crime',
    'Adventure',
    'Documentary',
    'Animation',
    'Mystery',
    'Sci-Fi',
    'Fantasy',
    'Family',
    'Biography',
    'History',
    'War',
    'Western',
    'Sport',
  ];
  const BATCH_SIZE = 18;

  for (const genre of genres) {
    if (list.length >= targetCount) break;
    const genreSorts = genre ? ['top', 'year', 'imdbRating'] : sorts;
    const maxSkip = genre ? (type === 'movie' ? 14000 : 8000) : type === 'movie' ? 22000 : 18000;

    for (const sort of genreSorts) {
      if (list.length >= targetCount) break;
      let emptyStreak = 0;

      for (let skip = 0; skip <= maxSkip && list.length < targetCount; skip += 50 * BATCH_SIZE) {
        const batchSkips = [];
        for (let i = 0; i < BATCH_SIZE; i++) {
          const s = skip + i * 50;
          if (s <= maxSkip) batchSkips.push(s);
        }

        const results = await Promise.all(
          batchSkips.map(async (s) => {
            try {
              const gPart = genre ? `genre=${encodeURIComponent(genre)}&` : '';
              const url = `https://v3-cinemeta.strem.io/catalog/${type}/${sort}/${gPart}skip=${s}.json`;
              const res = await fetchWithTimeout(url, {}, 7000);
              if (!res.ok) return [];
              const data = await res.json().catch(() => null);
              return Array.isArray(data?.metas) ? data.metas : [];
            } catch {
              return [];
            }
          })
        );

        let anyMetas = false;
        for (const metas of results) {
          if (metas.length > 0) anyMetas = true;
          for (const meta of metas) {
            if (list.length >= targetCount) break;
            const tmdbId = Number(meta.moviedb_id);
            const imdbId = String(meta.imdb_id || meta.id || '').trim();
            const name = String(meta.name || '').trim();
            const yMatch = String(meta.year || meta.releaseInfo || '').match(/(\d{4})/);
            const y = yMatch ? Number(yMatch[1]) : null;
            if (!tmdbId || !imdbId || !name || (y && y > 2025)) continue;
            if (seenTmdb.has(tmdbId) || seenImdb.has(imdbId) || seenTitle.has(name.toLowerCase())) {
              continue;
            }

            seenTmdb.add(tmdbId);
            seenImdb.add(imdbId);
            seenTitle.add(name.toLowerCase());

            const runtimeMin = meta.runtime ? parseInt(meta.runtime, 10) : 0;
            const defaultDur = category === 'tv_show' ? 2700 : 6600;
            const creator =
              Array.isArray(meta.director) && meta.director[0]
                ? meta.director[0]
                : category === 'tv_show'
                ? 'Television Series'
                : 'Feature Film';

            list.push({
              id: category === 'tv_show' ? `u_tv_${tmdbId}` : `u_${tmdbId}`,
              tmdbId,
              tmdbMediaType,
              imdbId,
              title: name,
              description: meta.description
                ? stripTags(meta.description).slice(0, 320).trim()
                : `Stream ${name}${y ? ` (${y})` : ''} in HD.`,
              releaseYear: y,
              posterUrl: meta.poster || `https://images.metahub.space/poster/small/${imdbId}/img`,
              durationSeconds: runtimeMin > 0 ? runtimeMin * 60 : defaultDur,
              authorOrCreator: creator,
              genres: Array.isArray(meta.genre) && meta.genre.length ? meta.genre.slice(0, 4) : ['Drama'],
              category,
            });
          }
        }

        if (!anyMetas) {
          emptyStreak += 1;
          if (emptyStreak >= 2) break;
        } else {
          emptyStreak = 0;
        }

        if (skip % 2500 === 0 || list.length >= targetCount) {
          console.log(
            `Cinemeta ${type}/${sort}${genre ? `/${genre}` : ''} skip=${skip}: ${list.length}/${targetCount}`
          );
        }
      }
    }
  }

  return list.slice(0, targetCount);
}

async function main() {
  const tStart = Date.now();
  console.log('Reading existing catalog...');
  const seedRaw = fs.existsSync(FULL_PATH)
    ? JSON.parse(fs.readFileSync(FULL_PATH, 'utf8'))
    : fs.existsSync(OLD_FULL_PATH)
    ? JSON.parse(fs.readFileSync(OLD_FULL_PATH, 'utf8'))
    : JSON.parse(fs.readFileSync(CORE_PATH, 'utf8'));

  const seedMovies = seedRaw.filter((i) => i.category === 'movie');
  const seedTv = seedRaw.filter((i) => i.category === 'tv_show');
  const seedAnime = seedRaw.filter((i) => i.category === 'anime');

  const fribb = await fetchFribbMaps();

  const [anime, movies, tvShows] = await Promise.all([
    expandAnimeFast(seedAnime, fribb),
    fetchCinemetaParallel('movie', seedMovies, TARGET_MOVIES),
    fetchCinemetaParallel('series', seedTv, TARGET_TV),
  ]);

  const all50000 = [...movies, ...tvShows, ...anime];
  console.log(
    `Done in ${((Date.now() - tStart) / 1000).toFixed(1)}s -> Movies: ${movies.length}, TV: ${tvShows.length}, Anime: ${anime.length}, Total: ${all50000.length}`
  );

  if (!fs.existsSync(PUBLIC_DIR)) {
    fs.mkdirSync(PUBLIC_DIR, { recursive: true });
  }
  fs.writeFileSync(FULL_PATH, JSON.stringify(all50000), 'utf8');
  console.log(
    `Saved ${FULL_PATH} (${(fs.statSync(FULL_PATH).size / 1024 / 1024).toFixed(2)} MB)`
  );

  const core3000 = [
    ...movies.slice(0, 1500),
    ...tvShows.slice(0, 750),
    ...anime.slice(0, 750),
  ];
  fs.writeFileSync(CORE_PATH, JSON.stringify(core3000), 'utf8');
  console.log(
    `Saved ${CORE_PATH} (${core3000.length} boot items, ${(fs.statSync(CORE_PATH).size / 1024 / 1024).toFixed(2)} MB)`
  );
}

main().catch((err) => {
  console.error('Fatal build error:', err);
  process.exit(1);
});
