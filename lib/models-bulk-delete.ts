/** Valid, unique model indexes, descending so splicing cannot shift later removals. */
export function selectedIndexesToRemove(selectedIndexes: Iterable<number>, modelCount: number): number[] {
  return [...new Set(selectedIndexes)]
    .filter((index) => Number.isInteger(index) && index >= 0 && index < modelCount)
    .sort((a, b) => b - a);
}

/** Copy the list, preserving retained model objects and all their fields. */
export function removeModelIndexes<T>(models: readonly T[], indexes: Iterable<number>): T[] {
  const remaining = [...models];
  for (const index of selectedIndexesToRemove(indexes, models.length)) {
    remaining.splice(index, 1);
  }
  return remaining;
}
