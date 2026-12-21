/**
 * The QuillPrint test copy's fake catalogue: made-up print services and stationery add-ons for
 * college students, prices in paise (INR). Nothing here comes from the real QuillPrint.
 */

export interface Category {
  readonly id: string;
  readonly name: string;
  readonly icon: string;
  readonly blurb: string;
}

export interface Product {
  readonly id: string;
  readonly name: string;
  readonly category: string;
  /** Price in paise (1 rupee = 100 paise). */
  readonly pricePaise: number;
  readonly blurb: string;
  readonly featured: boolean;
}

export const CATEGORIES: readonly Category[] = [
  {
    id: "printing",
    name: "Printing",
    icon: "🖨️",
    blurb: "Black-and-white or colour pages, one side or both.",
  },
  {
    id: "binding",
    name: "Binding",
    icon: "📚",
    blurb: "Spiral binding and soft binding for project reports.",
  },
  {
    id: "college-work",
    name: "Assignments and records",
    icon: "📝",
    blurb: "Assignments and lab records, ready to hand in.",
  },
  { id: "photos", name: "Photo prints", icon: "🖼️", blurb: "ID-size photos for forms and cards." },
  {
    id: "stationery",
    name: "Stationery add-ons",
    icon: "✏️",
    blurb: "Notebooks, pens and files to collect with your prints.",
  },
];

const item = (
  id: string,
  name: string,
  category: string,
  rupees: number,
  blurb: string,
  featured = false,
): Product => ({ id, name, category, pricePaise: Math.round(rupees * 100), blurb, featured });

export const PRODUCTS: readonly Product[] = [
  item(
    "bw-page",
    "Black-and-white printing, per page",
    "printing",
    2,
    "One side of an A4 sheet on 70 gsm paper. Notes, handouts and question papers.",
    true,
  ),
  item(
    "colour-page",
    "Colour printing, per page",
    "printing",
    10,
    "One side of an A4 sheet in full colour, for charts, diagrams and posters.",
    true,
  ),
  item(
    "double-sided-page",
    "Double-sided printing, per sheet",
    "printing",
    3,
    "Black-and-white on both sides of an A4 sheet: half the paper for long notes.",
  ),
  item(
    "a3-bw-page",
    "A3 black-and-white printing, per page",
    "printing",
    6,
    "Large sheets for drawings, circuit diagrams and maps.",
  ),
  item(
    "spiral-binding",
    "Spiral binding",
    "binding",
    40,
    "Plastic spiral with clear front and back covers, up to 200 sheets.",
    true,
  ),
  item(
    "soft-binding-report",
    "Soft binding for project reports",
    "binding",
    120,
    "Glued spine with a card cover, the usual finish for a final-year project report.",
    true,
  ),
  item(
    "assignment-printing",
    "Assignment printing, up to 20 pages",
    "college-work",
    45,
    "Black-and-white, stapled at the corner, ready to hand in at the department.",
    true,
  ),
  item(
    "lab-record-printing",
    "Lab record printing, up to 50 pages",
    "college-work",
    110,
    "Your experiments printed on ruled record sheets, punched for a file.",
  ),
  item(
    "id-photos-8",
    "ID-size photo prints, set of 8",
    "photos",
    60,
    "Passport and ID-card size prints from an uploaded photo, on glossy paper.",
    true,
  ),
  item(
    "id-photos-16",
    "ID-size photo prints, set of 16",
    "photos",
    100,
    "Enough for admission forms, hostel cards and exam halls.",
  ),
  item(
    "ruled-notebook",
    "A4 ruled notebook, 172 pages",
    "stationery",
    70,
    "70 gsm paper with a margin, for classes and rough work.",
  ),
  item(
    "gel-pens-5",
    "Gel pens, pack of 5",
    "stationery",
    75,
    "Blue, black and red gel pens that do not smudge on exam sheets.",
  ),
  item(
    "clear-files-5",
    "Clear document files, pack of 5",
    "stationery",
    90,
    "Button files that keep printouts flat and dry in your bag.",
  ),
];

export const MAX_QUERY_CHARS = 64;

export function findProduct(id: string): Product | undefined {
  return PRODUCTS.find((product) => product.id === id);
}

export function findCategory(id: string): Category | undefined {
  return CATEGORIES.find((category) => category.id === id);
}

export function featuredProducts(): readonly Product[] {
  return PRODUCTS.filter((product) => product.featured);
}

/**
 * Products in a category (any when undefined) whose name, category or description contains every
 * word of the query, case-insensitively. Pure.
 */
export function searchProducts(query: string, categoryId?: string): readonly Product[] {
  const words = query.slice(0, MAX_QUERY_CHARS).toLowerCase().split(/\s+/).filter(Boolean);
  return PRODUCTS.filter((product) => {
    if (categoryId !== undefined && product.category !== categoryId) return false;
    const category = findCategory(product.category)?.name ?? "";
    const text = `${product.name} ${category} ${product.blurb}`.toLowerCase();
    return words.every((word) => text.includes(word));
  });
}

/** Groups digits the Indian way: 1234567 -> 12,34,567. */
function indianGroups(digits: string): string {
  if (digits.length <= 3) return digits;
  const last3 = digits.slice(-3);
  const rest = digits.slice(0, -3);
  const pairs: string[] = [];
  for (let end = rest.length; end > 0; end -= 2)
    pairs.unshift(rest.slice(Math.max(0, end - 2), end));
  return `${pairs.join(",")},${last3}`;
}

/** Formats paise as rupees: 119500 -> "₹1,195", 12345 -> "₹123.45". Pure. */
export function formatInr(paise: number): string {
  const sign = paise < 0 ? "-" : "";
  const abs = Math.abs(Math.round(paise));
  const rupees = indianGroups(String(Math.floor(abs / 100)));
  const rest = abs % 100;
  return rest === 0 ? `${sign}₹${rupees}` : `${sign}₹${rupees}.${String(rest).padStart(2, "0")}`;
}
