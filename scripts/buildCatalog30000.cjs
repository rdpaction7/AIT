const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const readline = require('readline');
const { Readable } = require('stream');

const CORE_PATH = path.resolve(__dirname, '..', 'src', 'data', 'popularCatalog5000.json');
const PUBLIC_DIR = path.resolve(__dirname, '..', 'public', 'data');
const PREV_PATH_50 = path.resolve(PUBLIC_DIR, 'catalog50000.json');
const PREV_PATH_30 = path.resolve(PUBLIC_DIR, 'catalog30000.json');
const FULL_PATH = path.resolve(PUBLIC_DIR, 'catalog120000.json');

const TARGET_MOVIES = 80000;
const TARGET_TV = 20000;
const TARGET_ANIME = 20000;

async function fetchWithTimeout(url, opts = {}, timeoutMs = 15000) {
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

function normTitle(t) {
  return String(t || '').toLowerCase().replace(/[^a-z0-9]/g, '');
}

async function fetchFribbMaps() {
  console.log('Fetching Fribb anime-lists cross-ID table...');
  const byAni = new Map();
  const byMal = new Map();
  const res = await fetchWithTimeout(
    'https://raw.githubusercontent.com/Fribb/anime-lists/master/anime-list-mini.json',
    {},
    20000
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
    const tKey = normTitle(title);
    if (!title || !tKey || (ani && seenAni.has(ani)) || (mal && seenMal.has(mal)) || seenTitle.has(tKey)) {
      continue;
    }
    if (ani) seenAni.add(ani);
    if (mal) seenMal.add(mal);
    seenTitle.add(tKey);

    let uid = String(a.id || '').trim();
    if (!uid || usedAnimeIds.has(uid)) {
      uid = ani && !usedAnimeIds.has(`u_an_al_${ani}`)
        ? `u_an_al_${ani}`
        : mal && !usedAnimeIds.has(`u_an_mal_${mal}`)
        ? `u_an_mal_${mal}`
        : `u_an_idx_${anime.length}`;
    }
    usedAnimeIds.add(uid);
    anime.push({ ...a, id: uid, ...(mal ? { malId: mal } : {}) });
  }

  console.log(`Seed anime: ${anime.length}/${TARGET_ANIME}`);
  if (anime.length >= TARGET_ANIME) return anime.slice(0, TARGET_ANIME);

  console.log('Downloading manami anime-offline-database...');
  const res = await fetchWithTimeout(
    'https://github.com/manami-project/anime-offline-database/releases/latest/download/anime-offline-database-minified.json',
    {},
    30000
  );
  if (!res.ok) throw new Error(`Manami download failed: HTTP ${res.status}`);
  const db = await res.json();
  const entries = Array.isArray(db?.data) ? db.data : [];
  console.log(`Manami loaded ${entries.length} anime records.`);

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
    'mecha', 'isekai', 'psychological', 'music', 'mahou shoujo',
  ]);

  for (const item of ranked) {
    if (anime.length >= TARGET_ANIME) break;
    const e = item.raw;
    const title = String(e.title || '').trim();
    const tKey = normTitle(title);
    if (!title || !tKey) continue;
    if (
      (item.aniId && seenAni.has(item.aniId)) ||
      (item.malId && seenMal.has(item.malId)) ||
      seenTitle.has(tKey)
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
    seenTitle.add(tKey);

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

async function fetchImdbRatingsMap() {
  console.log('Streaming IMDb title.ratings.tsv.gz...');
  const res = await fetch('https://datasets.imdbws.com/title.ratings.tsv.gz', {
    signal: AbortSignal.timeout(60000),
  });
  if (!res.ok || !res.body) {
    throw new Error(`IMDb ratings fetch failed: HTTP ${res.status}`);
  }
  const map = new Map();
  const gunzip = zlib.createGunzip();
  const stream = Readable.fromWeb(res.body).pipe(gunzip);
  const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
  let first = true;
  for await (const line of rl) {
    if (first) {
      first = false;
      continue;
    }
    const tab1 = line.indexOf('\t');
    const tab2 = line.indexOf('\t', tab1 + 1);
    if (tab1 < 0 || tab2 < 0) continue;
    const votes = parseInt(line.slice(tab2 + 1), 10);
    if (votes >= 15) {
      const tconst = line.slice(0, tab1);
      const rating = parseFloat(line.slice(tab1 + 1, tab2)) || 0;
      map.set(tconst, votes * 100 + Math.round(rating * 10));
    }
  }
  console.log(`Loaded ${map.size} IMDb rated titles (>=15 votes).`);
  return map;
}

async function expandFromImdbBasics(
  ratingsMap,
  seedMovies,
  seedTv,
  targetMovies,
  targetTv
) {
  const movieSeenTmdb = new Set();
  const movieSeenImdb = new Set();
  const movieSeenTitleYear = new Set();
  const movieSeenIds = new Set();
  const movies = [];

  for (const m of seedMovies) {
    const tmdb = Number(m.tmdbId) || 0;
    const imdb = String(m.imdbId || '').trim();
    const tKey = normTitle(m.title);
    const tyKey = `${tKey}:${m.releaseYear || ''}`;
    if (!tKey || !m.id || movieSeenIds.has(m.id)) continue;
    if (tmdb && movieSeenTmdb.has(tmdb)) continue;
    if (imdb && movieSeenImdb.has(imdb)) continue;
    if (movieSeenTitleYear.has(tyKey)) continue;
    movieSeenIds.add(m.id);
    if (tmdb) movieSeenTmdb.add(tmdb);
    if (imdb) movieSeenImdb.add(imdb);
    movieSeenTitleYear.add(tyKey);
    movies.push(m);
  }

  const tvSeenTmdb = new Set();
  const tvSeenImdb = new Set();
  const tvSeenTitleYear = new Set();
  const tvSeenIds = new Set();
  const tvShows = [];

  for (const s of seedTv) {
    const tmdb = Number(s.tmdbId) || 0;
    const imdb = String(s.imdbId || '').trim();
    const tKey = normTitle(s.title);
    const tyKey = `${tKey}:${s.releaseYear || ''}`;
    if (!tKey || !s.id || tvSeenIds.has(s.id)) continue;
    if (tmdb && tvSeenTmdb.has(tmdb)) continue;
    if (imdb && tvSeenImdb.has(imdb)) continue;
    if (tvSeenTitleYear.has(tyKey)) continue;
    tvSeenIds.add(s.id);
    if (tmdb) tvSeenTmdb.add(tmdb);
    if (imdb) tvSeenImdb.add(imdb);
    tvSeenTitleYear.add(tyKey);
    tvShows.push(s);
  }

  console.log(
    `Seed movies: ${movies.length}/${targetMovies}, Seed TV: ${tvShows.length}/${targetTv}`
  );

  if (movies.length >= targetMovies && tvShows.length >= targetTv) {
    return {
      movies: movies.slice(0, targetMovies),
      tvShows: tvShows.slice(0, targetTv),
    };
  }

  console.log('Streaming IMDb title.basics.tsv.gz...');
  const res = await fetch('https://datasets.imdbws.com/title.basics.tsv.gz', {
    signal: AbortSignal.timeout(180000),
  });
  if (!res.ok || !res.body) {
    throw new Error(`IMDb basics fetch failed: HTTP ${res.status}`);
  }

  const movieCandidates = [];
  const tvCandidates = [];

  const gunzip = zlib.createGunzip();
  const stream = Readable.fromWeb(res.body).pipe(gunzip);
  const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
  let first = true;
  let scanned = 0;

  for await (const line of rl) {
    if (first) {
      first = false;
      continue;
    }
    scanned += 1;
    const cols = line.split('\t');
    if (cols.length < 9) continue;
    const tconst = cols[0];
    const titleType = cols[1];
    const isMovieType = titleType === 'movie' || titleType === 'tvMovie';
    const isTvType = titleType === 'tvSeries' || titleType === 'tvMiniSeries';
    if (!isMovieType && !isTvType) continue;
    if (cols[4] !== '0') continue; // skip adult titles

    const score = ratingsMap.get(tconst);
    if (!score) continue;

    const yearRaw = cols[5];
    const year = yearRaw && yearRaw !== '\\N' ? parseInt(yearRaw, 10) : null;
    if (!year || year < 1920 || year > 2025) continue;

    const primaryTitle = cols[2].trim();
    if (!primaryTitle) continue;
    const runtimeRaw = cols[7];
    const runtimeMin = runtimeRaw && runtimeRaw !== '\\N' ? parseInt(runtimeRaw, 10) : 0;
    const genresRaw = cols[8];
    const genres =
      genresRaw && genresRaw !== '\\N'
        ? genresRaw.split(',').slice(0, 4)
        : ['Drama'];

    // Skip Anime tagged Animation in TV if already anime? Keep all distinct TV series/movies per user request
    if (isMovieType) {
      if (movieSeenImdb.has(tconst)) continue;
      movieCandidates.push({
        score,
        tconst,
        title: primaryTitle,
        year,
        runtimeMin,
        genres,
        isMain: titleType === 'movie' ? 1 : 0,
      });
    } else {
      if (tvSeenImdb.has(tconst)) continue;
      tvCandidates.push({
        score,
        tconst,
        title: primaryTitle,
        year,
        runtimeMin,
        genres,
        isMain: titleType === 'tvSeries' ? 1 : 0,
      });
    }
  }

  console.log(
    `Scanned ${scanned} IMDb rows -> Movie candidates: ${movieCandidates.length}, TV candidates: ${tvCandidates.length}`
  );

  movieCandidates.sort((a, b) => (b.isMain - a.isMain) || (b.score - a.score));
  tvCandidates.sort((a, b) => (b.isMain - a.isMain) || (b.score - a.score));

  for (const c of movieCandidates) {
    if (movies.length >= targetMovies) break;
    const tKey = normTitle(c.title);
    const tyKey = `${tKey}:${c.year}`;
    if (!tKey || movieSeenImdb.has(c.tconst) || movieSeenTitleYear.has(tyKey)) continue;
    const id = `u_im_${c.tconst}`;
    if (movieSeenIds.has(id)) continue;

    movieSeenIds.add(id);
    movieSeenImdb.add(c.tconst);
    movieSeenTitleYear.add(tyKey);

    movies.push({
      id,
      tmdbId: null,
      tmdbMediaType: 'movie',
      imdbId: c.tconst,
      title: c.title,
      description: '',
      releaseYear: c.year,
      posterUrl: `https://images.metahub.space/poster/small/${c.tconst}/img`,
      durationSeconds: c.runtimeMin > 0 ? c.runtimeMin * 60 : 6000,
      authorOrCreator: 'Feature Film',
      genres: c.genres,
      category: 'movie',
    });
  }

  for (const c of tvCandidates) {
    if (tvShows.length >= targetTv) break;
    const tKey = normTitle(c.title);
    const tyKey = `${tKey}:${c.year}`;
    if (!tKey || tvSeenImdb.has(c.tconst) || tvSeenTitleYear.has(tyKey)) continue;
    const id = `u_im_tv_${c.tconst}`;
    if (tvSeenIds.has(id)) continue;

    tvSeenIds.add(id);
    tvSeenImdb.add(c.tconst);
    tvSeenTitleYear.add(tyKey);

    tvShows.push({
      id,
      tmdbId: null,
      tmdbMediaType: 'tv',
      imdbId: c.tconst,
      title: c.title,
      description: '',
      releaseYear: c.year,
      posterUrl: `https://images.metahub.space/poster/small/${c.tconst}/img`,
      durationSeconds: c.runtimeMin > 0 ? c.runtimeMin * 60 : 2700,
      authorOrCreator: 'Television Series',
      genres: c.genres,
      category: 'tv_show',
    });
  }

  return {
    movies: movies.slice(0, targetMovies),
    tvShows: tvShows.slice(0, targetTv),
  };
}

async function main() {
  const tStart = Date.now();
  console.log('Reading existing catalog...');
  const seedRaw = fs.existsSync(FULL_PATH)
    ? JSON.parse(fs.readFileSync(FULL_PATH, 'utf8'))
    : fs.existsSync(PREV_PATH_50)
    ? JSON.parse(fs.readFileSync(PREV_PATH_50, 'utf8'))
    : fs.existsSync(PREV_PATH_30)
    ? JSON.parse(fs.readFileSync(PREV_PATH_30, 'utf8'))
    : JSON.parse(fs.readFileSync(CORE_PATH, 'utf8'));

  const seedMovies = seedRaw.filter((i) => i.category === 'movie');
  const seedTv = seedRaw.filter((i) => i.category === 'tv_show');
  const seedAnime = seedRaw.filter((i) => i.category === 'anime');

  const [fribb, ratingsMap] = await Promise.all([
    fetchFribbMaps(),
    fetchImdbRatingsMap(),
  ]);

  const [anime, expanded] = await Promise.all([
    expandAnimeFast(seedAnime, fribb),
    expandFromImdbBasics(ratingsMap, seedMovies, seedTv, TARGET_MOVIES, TARGET_TV),
  ]);

  const { movies, tvShows } = expanded;

  // Global unique-ID guarantee across all categories
  const globalIds = new Set();
  const dedupAll = [];
  for (const item of [...movies, ...tvShows, ...anime]) {
    let uid = String(item.id || '').trim();
    if (!uid || globalIds.has(uid)) {
      uid = `${uid || 'u'}_${dedupAll.length}`;
    }
    globalIds.add(uid);
    dedupAll.push(uid === item.id ? item : { ...item, id: uid });
  }

  console.log(
    `Done in ${((Date.now() - tStart) / 1000).toFixed(1)}s -> Movies: ${movies.length}, TV: ${tvShows.length}, Anime: ${anime.length}, Total: ${dedupAll.length}, UniqueIDs: ${globalIds.size}`
  );

  if (!fs.existsSync(PUBLIC_DIR)) {
    fs.mkdirSync(PUBLIC_DIR, { recursive: true });
  }
  fs.writeFileSync(FULL_PATH, JSON.stringify(dedupAll), 'utf8');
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
