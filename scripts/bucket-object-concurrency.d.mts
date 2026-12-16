export const BUCKET_OBJECT_CONCURRENCY: 16
export function mapBucketObjects<T, R>(items: Iterable<T>, operation: (item: T, index: number) => Promise<R>): Promise<R[]>
export const BUCKET_OBJECT_BYTE_BUDGET: number
export function mapBucketObjectsWithinBytes<T, R>(
  items: Iterable<T>,
  weightOf: (item: T) => number,
  operation: (item: T, index: number) => Promise<R>,
  budget?: number,
): Promise<R[]>
