// Reserve a footer only when the entries cannot fit on a single page.
export function paginate(count, availableRows, requestedPage = 0) {
  const capacity = Math.max(1, availableRows)
  const size = count > capacity ? Math.max(1, capacity - 1) : capacity
  const pages = Math.max(1, Math.ceil(count / size))
  const page = Math.max(0, Math.min(requestedPage, pages - 1))
  return { size, pages, page, offset: page * size }
}
