-- Petty Cash: daily supplies (Milk tab). Each day's delivery is a normal
-- expense row (so the payer's balance goes down that day), tagged with the
-- item it belongs to so the Milk tab can show the month as a sheet and print
-- one monthly bill per vendor.
-- Run in the Supabase SQL editor (dev and prod) before deploying the code.

ALTER TABLE public.petty_cash_entries
  ADD COLUMN IF NOT EXISTS daily_item text;

CREATE INDEX IF NOT EXISTS petty_cash_entries_daily_item_idx
  ON public.petty_cash_entries (daily_item, entry_date)
  WHERE daily_item IS NOT NULL AND deleted_at IS NULL;

NOTIFY pgrst, 'reload schema';
