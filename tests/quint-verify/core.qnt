module core {
  pure val MAX_COUNT = 5

  pure def nextCount(c: int): int =
    if (c < MAX_COUNT) c + 1 else c
}
