/** Every file of a photo lives under this prefix; deleting the prefix deletes the photo's files. */
export function photoPrefix(photoId: string): string {
  return `photos/${photoId}/`;
}

export function photoKeys(photoId: string) {
  const prefix = photoPrefix(photoId);
  return {
    /** The upload; replaced by a re-encoded copy without metadata once processed. */
    original: `${prefix}original`,
    /** 256 px square, for map pins and lists. */
    thumb: `${prefix}thumb.webp`,
    /** At most 640 px square, the thumb's cut, for Explore's cards; stored once `hasCard` is true. */
    card: `${prefix}card.webp`,
    /** At most 1600 px on the long edge. */
    display: `${prefix}display.webp`,
  };
}

/** Anything that signs GET URLs (StorageService). Null when storage is off. */
export interface UrlSigner {
  signedGetUrl(key: string): string | null;
}

export function thumbUrl(
  signer: UrlSigner,
  photoId: string | null,
): string | null {
  return photoId ? signer.signedGetUrl(photoKeys(photoId).thumb) : null;
}

/** Null until the worker has made the photo's card copy: the app shows the thumb then. */
export function cardUrl(
  signer: UrlSigner,
  photo: { id: string; hasCard: boolean },
): string | null {
  return photo.hasCard ? signer.signedGetUrl(photoKeys(photo.id).card) : null;
}
