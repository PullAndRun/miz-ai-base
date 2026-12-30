import { z } from "zod";
import { createBoundedCache, readBoundedCache, writeBoundedCache } from "@/cache";
import { fetchWithRetry, readResponseBytes, readResponseJson } from "@/http";

const FETCH_TIMEOUT_MS = 20_000;
const MAX_WALLPAPER_METADATA_BYTES = 1024 * 1024;
const MAX_WALLPAPER_BYTES = 25 * 1024 * 1024;
const MAX_WALLPAPER_CACHE_ENTRIES = 4;

const bingImageSchema = z.looseObject({
  url: z.string().min(1),
  urlbase: z.string().min(1).optional(),
  hsh: z.string().min(1).optional(),
  startdate: z.string().min(1).optional(),
  start_date: z.string().min(1).optional(),
  copyright: z.string().min(1).optional(),
  title: z.string().min(1).optional(),
});

const bingWallpaperSchema = z.looseObject({
  url: z.string().min(1).optional(),
  images: z.array(bingImageSchema).min(1).optional(),
});

type BingImage = z.infer<typeof bingImageSchema>;

export type Wallpaper = {
  id: string;
  date?: string;
  title?: string;
  copyright: string;
  imageBase64: string;
};

let cachedWallpapers = createBoundedCache<string, Wallpaper>(MAX_WALLPAPER_CACHE_ENTRIES);
const pendingWallpaperRequests = new Map<string, Promise<Wallpaper>>();

/**
 * Fetches the lightweight daily metadata on every request, but only downloads
 * the image itself when Bing publishes a new wallpaper.
 */
export const getDailyWallpaper = (apiUrl: string, imageBaseUrl: string): Promise<Wallpaper> => {
  const cacheKey = `${apiUrl}\n${imageBaseUrl}`;
  let pendingRequest = pendingWallpaperRequests.get(cacheKey);
  if (!pendingRequest) {
    pendingRequest = refreshDailyWallpaper(cacheKey, apiUrl, imageBaseUrl).finally(() => {
      pendingWallpaperRequests.delete(cacheKey);
    });
    pendingWallpaperRequests.set(cacheKey, pendingRequest);
  }

  return pendingRequest;
};

/**
 * Adds a small irregular pause between group deliveries so a daily broadcast
 * does not look like a tightly timed blast to QQ's risk controls.
 */
export const getWallpaperSendDelayMs = (
  intervalMs: number,
  jitterMs: number,
  random: () => number = Math.random,
) => intervalMs + Math.floor(random() * jitterMs);

export const createWallpaperMessage = (wallpaper: Wallpaper, now = new Date()) => [
  {
    type: "text",
    data: {
      text: [
        `🌄 今日风景 · ${formatLocalDate(now)}`,
        "新的一天，先把这片风景送到你眼前。",
      ].join("\n"),
    },
  },
  {
    type: "image",
    data: {
      file: `base64://${wallpaper.imageBase64}`,
    },
  },
  {
    type: "text",
    data: {
      text: [
        ...(wallpaper.title ? [`「${wallpaper.title}」`] : []),
        `📷 图片版权 · ${wallpaper.copyright}`,
        "愿它给今天添上一点好心情。",
      ].join("\n"),
    },
  },
];

const refreshDailyWallpaper = async (
  cacheKey: string,
  apiUrl: string,
  imageBaseUrl: string,
): Promise<Wallpaper> => {
  const cachedWallpaperRead = readBoundedCache(cachedWallpapers, cacheKey);
  cachedWallpapers = cachedWallpaperRead.cache;
  const cachedWallpaper = cachedWallpaperRead.value;
  try {
    const image = await fetchWallpaperMetadata(apiUrl);
    const id = image.hsh ?? image.url;

    if (cachedWallpaper?.id === id) {
      return cachedWallpaper;
    }

    const imageBase64 = await fetchImageAsBase64(resolveHighestQualityImageUrl(image, imageBaseUrl));
    const wallpaper = {
      id,
      date: image.startdate ?? image.start_date,
      title: cleanText(image.title),
      copyright: cleanText(image.copyright) ?? "Bing 每日一图",
      imageBase64,
    };
    cachedWallpapers = writeBoundedCache(cachedWallpapers, cacheKey, wallpaper);
    return wallpaper;
  } catch (error) {
    if (cachedWallpaper) {
      return cachedWallpaper;
    }

    throw error;
  }
};

const fetchWallpaperMetadata = async (apiUrl: string) => {
  const response = await fetchWithRetry(apiUrl, { timeoutMs: FETCH_TIMEOUT_MS });

  const payload = bingWallpaperSchema.parse(
    await readResponseJson(response, MAX_WALLPAPER_METADATA_BYTES),
  );
  if (payload.images?.[0]) {
    return payload.images[0];
  }

  if (payload.url) {
    return bingImageSchema.parse(payload);
  }

  throw new Error("Wallpaper API response has no image");
};

const fetchImageAsBase64 = async (url: string) => {
  const response = await fetchWithRetry(url, { timeoutMs: FETCH_TIMEOUT_MS });

  // Base64 only changes the transport representation; the downloaded image
  // bytes are forwarded unchanged and are never decoded or re-encoded here.
  return (await readResponseBytes(response, MAX_WALLPAPER_BYTES)).toString("base64");
};

const resolveHighestQualityImageUrl = (image: BingImage, imageBaseUrl: string) => {
  // Bing's metadata URL normally points at a 1920x1080 rendition. `urlbase`
  // identifies the same image and supports the original UHD rendition.
  const url = image.urlbase ? `${image.urlbase}_UHD.jpg` : image.url;
  return resolveImageUrl(url, imageBaseUrl);
};

const resolveImageUrl = (url: string, imageBaseUrl: string) =>
  /^[a-z][a-z\d+.-]*:/i.test(url) ? url : new URL(url, imageBaseUrl).href;

const cleanText = (value: string | undefined) => value?.trim() || undefined;

const formatLocalDate = (value: Date) => {
  const year = value.getFullYear();
  const month = String(value.getMonth() + 1).padStart(2, "0");
  const day = String(value.getDate()).padStart(2, "0");
  return `${year}年${month}月${day}日`;
};
