-- ============================================================================
-- Migration 0002: Initial Catalog Seed (Idempotent)
-- Seeds the 4 playbooks from the original storefront.
-- Note: The 3 paid packs start as 'draft' until their files are uploaded
--       and verified in /admin. Only the free guide starts 'published'.
-- ============================================================================

insert into public.products (
  slug,
  name,
  category,
  description,
  label_text,
  price_paise,
  currency,
  color,
  text_color,
  status,
  sort_order
)
values
  (
    'the-productized-freelancer',
    'The Productized Freelancer',
    'Free guide',
    'Learn how to turn a skill into a clearly packaged service business, sell defined outcomes, and build a repeatable offer.',
    'Free guide',
    0,
    'INR',
    '#EDE4D0',
    '#171717',
    'published',
    1
  ),
  (
    'low-budget-starter-pack',
    'Low-Budget Starter Pack',
    'Low-budget businesses',
    'Practical business opportunities you can validate and launch with limited starting capital.',
    'Business pack',
    49900,
    'INR',
    '#233F7A',
    '#F7F5F0',
    'draft',
    2
  ),
  (
    'weekend-side-hustle-pack',
    'Weekend Side Hustle Pack',
    'Side hustles',
    'Flexible business models designed around a full-time job, college, or limited working hours.',
    'Business pack',
    49900,
    'INR',
    '#D9C7A3',
    '#171717',
    'draft',
    3
  ),
  (
    'ai-services-business-pack',
    'AI Services Business Pack',
    'AI and digital services',
    'Practical AI-powered services you can package and sell to businesses and online customers.',
    'Business pack',
    69900,
    'INR',
    '#1F4033',
    '#F7F5F0',
    'draft',
    4
  )
on conflict (slug) do nothing;
