module spec {
  import core.* from "./core"

  var count: int

  action init = {
    count' = 0
  }

  action step = any {
    count' = nextCount(count),
    count' = 0,
  }

  val boundedInv = count >= 0 and count <= MAX_COUNT
}
