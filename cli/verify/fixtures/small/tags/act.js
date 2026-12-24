/** What a button of a tag does: it opens the tag, or takes it away. */
export const act = (kind, tag) => (kind === 'open' ? { title: `About ${tag}` } : { title: '', gone: tag });
