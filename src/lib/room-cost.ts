/** What sleeping at the Village costs a guest. Babies and staff sleep free. Shared by the France RSVP page and its script. */
export const roomCost = (nights: number, pricePerNight: number, isFree: boolean): number => (isFree ? 0 : nights * pricePerNight);

export const formatEuros = (euros: number, lang: string): string =>
  new Intl.NumberFormat(lang, { style: 'currency', currency: 'EUR', maximumFractionDigits: euros % 1 ? 2 : 0 }).format(euros);
