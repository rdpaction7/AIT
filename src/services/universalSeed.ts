import {
  fetchAllMediaSourcesAdmin,
  fetchCategories,
  saveMediaItem,
  syncGenreCategories,
} from './firestoreService';
import { fetchOmdbDetails } from './omdbService';
import type { MediaItem } from '../types';

export interface RequestedUniversalMovie {
  tmdbId: number;
  universalUrl: string;
  mediaUrl: string;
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
    mediaUrl:
      'https://hls.shegu.net/39135465.m3u8?sign=87b0b20bb16c5fd1d3eb881314ab905a9835a12bHs5&t=1796805234&client=febbox&KEY7=febbox_video_quality_list_v4&KEY8=2614595&IP=2a02%3Ac207%3A2336%3A1229%3A%3A1&platform=web',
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
    mediaUrl:
      'https://hls.shegu.net/40095071.m3u8?sign=fc5a3c52e7addb92cb49cf97931805a876ed92e4Hs5&t=1796805800&client=febbox&KEY7=febbox_video_quality_list_v4&KEY8=2614436&IP=2a02%3Ac207%3A2336%3A1229%3A%3A1&platform=web',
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
    mediaUrl:
      'https://hls.shegu.net/9376895.m3u8?sign=9ec3bc4e9504c09593ecdb1cf6966173bf7b1172H02&t=1796804629&client=febbox&KEY7=febbox_video_quality_list_v4&KEY8=2613645&IP=2a02%3Ac207%3A2336%3A1229%3A%3A1&platform=web',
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
    mediaUrl: 'https://cookiebakers23blog.xyz/play/6c8b118154df842f/master.m3u8',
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
    mediaUrl: 'https://cookiebakers23blog.xyz/play/d9bc747a25eb097e/master.m3u8',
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
  syncExistingStreams = false
): Promise<number> {
  const missing = REQUESTED_UNIVERSAL_MOVIES.filter(
    (req) => !catalog.some((item) => item.imdbId === req.fallback.imdbId || item.tmdbId === req.tmdbId)
  );

  let updatedExisting = 0;
  if (syncExistingStreams && catalog.length > 0) {
    try {
      const secretsMap = await fetchAllMediaSourcesAdmin(200);
      for (const req of REQUESTED_UNIVERSAL_MOVIES) {
        const existingItem = catalog.find(
          (item) => item.imdbId === req.fallback.imdbId || item.tmdbId === req.tmdbId
        );
        if (!existingItem || !req.mediaUrl) continue;
        const sec = secretsMap[existingItem.id];
        if (!sec?.mediaUrl) {
          await saveMediaItem(
            {
              id: existingItem.id,
              title: existingItem.title,
              description: existingItem.description,
              category: existingItem.category,
              genres: existingItem.genres,
              releaseYear: existingItem.releaseYear,
              thumbnailUrl: existingItem.thumbnailUrl,
              sourceType: 'direct',
              mediaUrl: req.mediaUrl,
              embedUrl: sec?.embedUrl || '',
              universalUrl: sec?.universalUrl || req.universalUrl,
              subtitleUrl: sec?.subtitleUrl || '',
              durationSeconds: existingItem.durationSeconds,
              authorOrCreator: existingItem.authorOrCreator,
              featured: existingItem.featured,
              externalSourceId: sec?.externalSourceId || '',
              imdbId: existingItem.imdbId || req.fallback.imdbId,
              tmdbId: existingItem.tmdbId ?? req.tmdbId,
              tmdbMediaType: existingItem.tmdbMediaType || 'movie',
            },
            adminUid
          );
          updatedExisting += 1;
        }
      }
    } catch {
      // Non-fatal if admin sources read fails
    }
  }

  if (missing.length === 0) return updatedExisting;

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

      if (entry.fallback.imdbId) {
        try {
          const details = await fetchOmdbDetails({ imdbId: entry.fallback.imdbId });
          if (details?.title) {
            title = details.title;
            description = details.description || description;
            releaseYear = details.releaseYear ?? releaseYear;
            if (details.posterUrl) thumbnailUrl = details.posterUrl;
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
          mediaUrl: entry.mediaUrl,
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

  return added + updatedExisting;
}
