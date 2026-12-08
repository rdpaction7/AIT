import { fetchCategories, saveMediaItem, syncGenreCategories } from './firestoreService';
import { fetchTmdbDetails, resolveTmdbPosterUrl } from './tmdbService';
import type { MediaItem, TmdbApiConfig } from '../types';

export interface RequestedUniversalMovie {
  tmdbId: number;
  universalUrl: string;
  fallback: {
    title: string;
    description: string;
    releaseYear: number;
    posterUrl: string;
    durationSeconds: number;
    authorOrCreator: string;
    genres: string[];
    imdbId: string;
  };
}

export const REQUESTED_UNIVERSAL_MOVIES: RequestedUniversalMovie[] = [
  {
    tmdbId: 1339713,
    universalUrl: 'https://sleepy.lat/m/obsession-1339713/w',
    fallback: {
      title: 'Obsession',
      description:
        "After breaking the mysterious 'One Wish Willow' to win his crush's heart, a hopeless romantic finds himself getting exactly what he asked for.",
      releaseYear: 2026,
      posterUrl: 'https://image.tmdb.org/t/p/w780/bRwnj8WEKBCvmfeUNOukJPwB43K.jpg',
      durationSeconds: 109 * 60,
      authorOrCreator: 'Curry Barker',
      genres: ['Horror', 'Thriller'],
      imdbId: 'tt37287335',
    },
  },
  {
    tmdbId: 656908,
    universalUrl: 'https://sleepy.lat/m/ramayana-rise-of-a-legend-656908/w',
    fallback: {
      title: 'Ramayana: Rise of a Legend',
      description:
        'An ancient epic follows a young prince and princess whose marriage and subsequent exile mark the beginning of a legendary confrontation between righteousness and tyranny.',
      releaseYear: 2026,
      posterUrl: 'https://image.tmdb.org/t/p/w780/vBQ7wks68OhJKlb3RnXSl2yXBXK.jpg',
      durationSeconds: 193 * 60,
      authorOrCreator: 'Nitesh Tiwari',
      genres: ['Action', 'Adventure', 'Drama'],
      imdbId: 'tt27988879',
    },
  },
  {
    tmdbId: 1163258,
    universalUrl: 'https://sleepy.lat/m/12th-fail-1163258/w',
    fallback: {
      title: '12th Fail',
      description:
        'Based on the true story of IPS officer Manoj Kumar Sharma, 12th Fail sheds light on fearlessly embracing the idea of restarting your academic journey and reclaiming your destiny.',
      releaseYear: 2023,
      posterUrl: 'https://image.tmdb.org/t/p/w780/eebUPRI4Z5e1Z7Hev4JZAwMIFkX.jpg',
      durationSeconds: 146 * 60,
      authorOrCreator: 'Vidhu Vinod Chopra',
      genres: ['Drama'],
      imdbId: 'tt23849204',
    },
  },
  {
    tmdbId: 20453,
    universalUrl: 'https://sleepy.lat/m/3-idiots-20453/w',
    fallback: {
      title: '3 Idiots',
      description:
        'Two friends are searching for their long lost companion. They revisit their college days and recall the memories of their friend who inspired them to think differently.',
      releaseYear: 2009,
      posterUrl: 'https://image.tmdb.org/t/p/w780/66A9MqXOyVFCssoloscw79z8Tew.jpg',
      durationSeconds: 171 * 60,
      authorOrCreator: 'Rajkumar Hirani',
      genres: ['Drama', 'Comedy'],
      imdbId: 'tt1187043',
    },
  },
  {
    tmdbId: 579974,
    universalUrl: 'https://sleepy.lat/m/rrr-579974/w',
    fallback: {
      title: 'RRR',
      description:
        "A fictional history of two legendary revolutionaries' journey away from home before they began fighting for their country in the 1920s.",
      releaseYear: 2022,
      posterUrl: 'https://image.tmdb.org/t/p/w780/wE0I6efAW4cDDmZQWtwZMOW44EJ.jpg',
      durationSeconds: 187 * 60,
      authorOrCreator: 'S. S. Rajamouli',
      genres: ['Action', 'History', 'Drama'],
      imdbId: 'tt8178634',
    },
  },
];

export async function ensureRequestedUniversalMovies(
  catalog: MediaItem[],
  adminUid: string,
  tmdbConfig: TmdbApiConfig
): Promise<number> {
  const missing = REQUESTED_UNIVERSAL_MOVIES.filter(
    (req) => !catalog.some((item) => item.tmdbId === req.tmdbId)
  );
  if (missing.length === 0) return 0;

  let existingCategories = await fetchCategories().catch(() => []);
  let added = 0;

  for (const entry of missing) {
    try {
      let title = entry.fallback.title;
      let description = entry.fallback.description;
      let releaseYear: number | null = entry.fallback.releaseYear;
      let thumbnailUrl = entry.fallback.posterUrl;
      let durationSeconds: number | null = entry.fallback.durationSeconds;
      let authorOrCreator = entry.fallback.authorOrCreator;
      let genres = entry.fallback.genres;
      let category: MediaItem['category'] = 'movie';

      if (tmdbConfig?.apiKey && tmdbConfig.apiKey !== 'YOUR_TMDB_API_KEY_HERE') {
        try {
          const details = await fetchTmdbDetails(tmdbConfig, entry.tmdbId, 'movie');
          if (details?.title) {
            title = details.title;
            description = details.description || description;
            releaseYear = details.releaseYear ?? releaseYear;
            const resolvedPoster = resolveTmdbPosterUrl(details.posterPath, tmdbConfig.imageBaseUrl);
            if (resolvedPoster) thumbnailUrl = resolvedPoster;
            durationSeconds = details.durationSeconds ?? durationSeconds;
            authorOrCreator = details.authorOrCreator || authorOrCreator;
            if (details.genres?.length) genres = details.genres;
            category = details.category || category;
          }
        } catch {
          // Fall back to curated metadata
        }
      }

      await saveMediaItem(
        {
          title,
          description,
          category,
          genres,
          releaseYear,
          thumbnailUrl,
          sourceType: 'direct',
          mediaUrl: '',
          embedUrl: '',
          universalUrl: entry.universalUrl,
          subtitleUrl: '',
          durationSeconds,
          authorOrCreator,
          featured: false,
          externalSourceId: '',
          imdbId: entry.fallback.imdbId,
          tmdbId: entry.tmdbId,
          tmdbMediaType: 'movie',
        },
        adminUid
      );

      if (genres.length > 0) {
        await syncGenreCategories(genres, category, existingCategories).catch(() => {});
        existingCategories = await fetchCategories().catch(() => existingCategories);
      }
      added += 1;
    } catch (err) {
      console.error(`Failed seeding universal movie ${entry.tmdbId}:`, err);
    }
  }

  return added;
}
