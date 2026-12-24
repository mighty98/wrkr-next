// Prices are kept in cents.
export const formatPrice = (cents) => `$${(cents / 100).toFixed(2)}`;
