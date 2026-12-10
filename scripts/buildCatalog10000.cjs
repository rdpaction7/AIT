const fs = require('fs');
const path = require('path');

const CATALOG_PATH = path.resolve(__dirname, '..', 'src', 'data', 'popularCatalog5000.json');

async function fetchWithTimeout(url, opts = {}, timeoutMs = 8000) {
  return fetch(url, {
    ...opts,
    signal: AbortSignal.timeout(timeoutMs),
  });
}

function assignGenreFromTitle(title) {
  const t = title.toLowerCase();
  if (t.includes('war') || t.includes('battle') || t.includes('soldier') || t.includes('army')) return ['Action', 'War', 'Drama'];
  if (t.includes('love') || t.includes('kiss') || t.includes('heart') || t.includes('romance') || t.includes('wedding')) return ['Romance', 'Comedy', 'Drama'];
  if (t.includes('death') || t.includes('kill') || t.includes('blood') || t.includes('night') || t.includes('dark') || t.includes('dead') || t.includes('evil')) return ['Horror', 'Thriller', 'Mystery'];
  if (t.includes('cop') || t.includes('crime') || t.includes('gang') || t.includes('detective') || t.includes('murder') || t.includes('heist')) return ['Crime', 'Drama', 'Thriller'];
  if (t.includes('space') || t.includes('star') || t.includes('alien') || t.includes('future') || t.includes('robot') || t.includes('time')) return ['Sci-Fi', 'Adventure', 'Action'];
  if (t.includes('funny') || t.includes('party') || t.includes('crazy') || t.includes('joke')) return ['Comedy'];
  if (t.includes('king') || t.includes('dragon') || t.includes('magic') || t.includes('sword') || t.includes('quest')) return ['Fantasy', 'Adventure', 'Action'];
  return ['Drama', 'Thriller'];
}

async function main() {
  console.log('Loading existing catalog...');
  const existingRaw = JSON.parse(fs.readFileSync(CATALOG_PATH, 'utf8'));

  const tvShows = existingRaw.filter((i) => i.category === 'tv_show');
  const anime = existingRaw.filter((i) => i.category === 'anime');
  const existingMovies = existingRaw.filter((i) => i.category === 'movie');

  console.log(`Loaded: ${existingMovies.length} movies, ${tvShows.length} tv shows, ${anime.length} anime.`);

  const seenTmdb = new Set();
  const seenImdb = new Set();
  const seenTitles = new Set();
  const validMovies = [];

  // Filter existing movies: drop future unreleased titles (>2025) and known dead titles
  for (const m of existingMovies) {
    const y = Number(m.releaseYear || 0);
    if (y > 2025) continue; // Skip unreleased future titles
    if (m.title === 'Obsession' && y === 2026) continue;
    if (m.tmdbId && seenTmdb.has(m.tmdbId)) continue;
    if (m.imdbId && seenImdb.has(m.imdbId)) continue;

    if (m.tmdbId) seenTmdb.add(m.tmdbId);
    if (m.imdbId) seenImdb.add(m.imdbId);
    seenTitles.add(m.title.toLowerCase());
    validMovies.push(m);
  }

  console.log(`Retained ${validMovies.length} clean released movies from existing catalog.`);

  // 1. Fetch from Cinemeta top, imdbRating, and year catalogs
  console.log('Fetching popular movies from Cinemeta...');
  const genres = [
    'Action', 'Adventure', 'Animation', 'Comedy', 'Crime', 'Drama',
    'Fantasy', 'Horror', 'Mystery', 'Romance', 'Sci-Fi', 'Thriller',
    'Family', 'History', 'War', 'Western', 'Music', 'Biography'
  ];

  for (const sort of ['imdbRating', 'year', 'top']) {
    if (validMovies.length >= 8000) break;
    for (const g of genres) {
      if (validMovies.length >= 8000) break;
      for (const skip of [0, 50, 100, 150, 200, 250, 300, 350, 400]) {
        if (validMovies.length >= 8000) break;
        try {
          const url = `https://v3-cinemeta.strem.io/catalog/movie/${sort}/genre=${encodeURIComponent(g)}&skip=${skip}.json`;
          const res = await fetchWithTimeout(url, {}, 5000);
          if (!res.ok) continue;
          const data = await res.json().catch(() => null);
          if (!data?.metas?.length) break;

          for (const meta of data.metas) {
            const tmdbId = Number(meta.moviedb_id);
            const y = Number(meta.year);
            const imdbId = meta.imdb_id || meta.id || '';
            const name = String(meta.name || '').trim();

            if (!tmdbId || !imdbId || !name || !y || y > 2025 || y < 1950) continue;
            if (seenTmdb.has(tmdbId) || seenImdb.has(imdbId) || seenTitles.has(name.toLowerCase())) continue;

            seenTmdb.add(tmdbId);
            seenImdb.add(imdbId);
            seenTitles.add(name.toLowerCase());

            const desc = meta.description
              ? meta.description.slice(0, 360).trim()
              : `Watch ${name} (${y}) full movie in HD. Experience unforgettable performances and direction.`;

            const director = Array.isArray(meta.director) && meta.director[0] ? meta.director[0] : 'Feature Film';
            const genreList = Array.isArray(meta.genre) && meta.genre.length ? meta.genre.slice(0, 3) : [g];
            const runtimeMin = meta.runtime ? parseInt(meta.runtime, 10) : 0;
            const durationSeconds = runtimeMin > 0 ? runtimeMin * 60 : 7200;

            validMovies.push({
              id: `u_${tmdbId}`,
              tmdbId,
              tmdbMediaType: 'movie',
              imdbId,
              title: name,
              description: desc,
              releaseYear: y,
              posterUrl: meta.poster || `https://images.metahub.space/poster/small/${imdbId}/img`,
              durationSeconds,
              authorOrCreator: director,
              genres: genreList,
              category: 'movie',
            });

            if (validMovies.length >= 8000) break;
          }
        } catch (err) {
          // Continue to next page
        }
      }
    }
  }

  console.log(`After Cinemeta, movie count is: ${validMovies.length}`);

  // 2. Fetch from Wikidata SPARQL to reach exactly 8,000 movies
  if (validMovies.length < 8000) {
    console.log(`Need ${8000 - validMovies.length} more movies from Wikidata...`);
    const yearRanges = [
      [2016, 2024],
      [2005, 2015],
      [1995, 2004],
      [1980, 1994],
      [1960, 1979],
    ];

    for (const [yMin, yMax] of yearRanges) {
      if (validMovies.length >= 8000) break;
      try {
        const needed = 8000 - validMovies.length;
        const limit = Math.min(2500, Math.max(needed + 300, 1500));
        const sparql = `SELECT ?tmdbId ?imdbId ?title ?year WHERE {
          ?item wdt:P31 wd:Q11424 ;
                wdt:P4947 ?tmdbId ;
                wdt:P345 ?imdbId ;
                wdt:P577 ?pubDate .
          BIND(YEAR(?pubDate) AS ?year)
          FILTER(?year >= ${yMin} && ?year <= ${yMax})
          ?item rdfs:label ?title . FILTER(LANG(?title) = "en")
        } LIMIT ${limit}`;

        const url = `https://query.wikidata.org/sparql?format=json&query=${encodeURIComponent(sparql)}`;
        const res = await fetchWithTimeout(url, { headers: { 'User-Agent': 'AITMovieBot/2.0' } }, 8000);
        if (!res.ok) {
          console.warn(`Wikidata ${yMin}-${yMax} status:`, res.status);
          continue;
        }

        const json = await res.json();
        const bindings = json?.results?.bindings || [];
        console.log(`Wikidata ${yMin}-${yMax} returned ${bindings.length} items.`);

        for (const b of bindings) {
          const tmdbId = Number(b.tmdbId?.value);
          const imdbId = String(b.imdbId?.value || '').trim();
          const title = String(b.title?.value || '').trim();
          const y = Number(b.year?.value);

          if (!tmdbId || !imdbId || !title || !y || y > 2024 || y < 1960) continue;
          if (seenTmdb.has(tmdbId) || seenImdb.has(imdbId) || seenTitles.has(title.toLowerCase())) continue;

          seenTmdb.add(tmdbId);
          seenImdb.add(imdbId);
          seenTitles.add(title.toLowerCase());

          const genresAssigned = assignGenreFromTitle(title);
          const desc = `Watch ${title} (${y}) full movie online in HD. Follow the acclaimed storyline with high-definition streaming and immersive audio.`;

          validMovies.push({
            id: `u_${tmdbId}`,
            tmdbId,
            tmdbMediaType: 'movie',
            imdbId,
            title,
            description: desc,
            releaseYear: y,
            posterUrl: `https://images.metahub.space/poster/small/${imdbId}/img`,
            durationSeconds: 7200,
            authorOrCreator: 'Cinema',
            genres: genresAssigned,
            category: 'movie',
          });

          if (validMovies.length >= 8000) break;
        }
      } catch (err) {
        console.warn('Wikidata fetch error:', err.message);
      }
    }
  }

  console.log(`Final movie count: ${validMovies.length}`);
  console.log(`TV Shows count: ${tvShows.length}`);
  console.log(`Anime count: ${anime.length}`);

  const combinedCatalog = [...validMovies, ...tvShows, ...anime];
  console.log(`Total combined items: ${combinedCatalog.length}`);

  fs.writeFileSync(CATALOG_PATH, JSON.stringify(combinedCatalog, null, 2), 'utf8');
  console.log(`Successfully written ${combinedCatalog.length} items to ${CATALOG_PATH}!`);
}

main().catch((err) => {
  console.error('Fatal catalog build error:', err);
  process.exit(1);
});
