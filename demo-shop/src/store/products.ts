/** CampusKart's fake catalogue: made-up products for college students, prices in paise (INR). */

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
    id: "stationery",
    name: "Stationery",
    icon: "✏️",
    blurb: "Pens, highlighters and desk basics.",
  },
  { id: "notebooks", name: "Notebooks", icon: "📓", blurb: "Ruled, graph and lab journals." },
  { id: "calculators", name: "Calculators", icon: "🧮", blurb: "Exam-friendly calculators." },
  { id: "lab-gear", name: "Lab gear", icon: "🥼", blurb: "Lab coats, goggles and gloves." },
  { id: "bags", name: "Bags", icon: "🎒", blurb: "Backpacks, sleeves and drawing tubes." },
  { id: "printing", name: "Printing packs", icon: "🖨️", blurb: "Prepaid pages and binding." },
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
    "gel-pens-10",
    "Smooth gel pens, pack of 10",
    "stationery",
    149,
    "Blue, black and red gel pens that do not smudge on exam sheets.",
    true,
  ),
  item(
    "highlighters-6",
    "Pastel highlighters, set of 6",
    "stationery",
    189,
    "Chisel tips for wide and fine lines.",
  ),
  item(
    "geometry-box",
    "Geometry box with compass",
    "stationery",
    239,
    "Compass, divider, protractor, set squares and a 15 cm scale.",
  ),
  item(
    "sticky-notes",
    "Sticky notes, 400 sheets",
    "stationery",
    99,
    "Four colours for revision reminders.",
  ),
  item(
    "ruled-notebook-5",
    "A4 ruled notebooks, pack of 5",
    "notebooks",
    325,
    "172 pages each, 70 gsm paper.",
    true,
  ),
  item(
    "graph-notebook",
    "Graph notebook, 200 pages",
    "notebooks",
    120,
    "1 mm grid for plots and circuit sketches.",
  ),
  item(
    "lab-journal",
    "Spiral lab journal",
    "notebooks",
    180,
    "Numbered pages with a record table on each sheet.",
  ),
  item(
    "ck-300-calculator",
    "CK-300 scientific calculator",
    "calculators",
    1195,
    "417 functions, two-line display, solar and battery power.",
    true,
  ),
  item(
    "pocket-calculator",
    "Pocket calculator",
    "calculators",
    299,
    "Eight digits, big keys, fits in a pencil case.",
  ),
  item(
    "ck-g90-graphing",
    "CK-G90 graphing calculator",
    "calculators",
    6499,
    "Plots, tables and statistics on a backlit screen.",
  ),
  item(
    "lab-coat-cotton",
    "Cotton lab coat (S to XXL)",
    "lab-gear",
    549,
    "Full sleeves, three pockets, easy to wash.",
    true,
  ),
  item(
    "safety-goggles",
    "Anti-fog safety goggles",
    "lab-gear",
    249,
    "Fits over glasses, vented sides.",
  ),
  item("nitrile-gloves-50", "Nitrile gloves, box of 50", "lab-gear", 399, "Powder-free, size M."),
  item(
    "campus-backpack",
    "Campus backpack, 28 L",
    "bags",
    1299,
    "Padded laptop pocket and a bottle holder.",
    true,
  ),
  item(
    "laptop-sleeve",
    "Laptop sleeve, 15 inch",
    "bags",
    649,
    "Water-resistant shell with a zip pocket.",
  ),
  item(
    "drawing-tube",
    "Drawing tube for A2 sheets",
    "bags",
    449,
    "Telescopic tube with a shoulder strap.",
  ),
  item(
    "print-pack-100",
    "Print pack: 100 B/W pages",
    "printing",
    150,
    "Prepaid black-and-white A4 pages at any partner print shop.",
    true,
  ),
  item(
    "print-pack-colour-25",
    "Print pack: 25 colour pages",
    "printing",
    250,
    "Prepaid colour A4 pages for posters and reports.",
  ),
  item(
    "spiral-binding",
    "Spiral binding voucher",
    "printing",
    40,
    "One spiral binding for up to 200 sheets.",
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
