INSERT INTO public.ema( created_at, tradingsymbol, ema, instrument_token, 
highest_high, lowest_low, last_close)
	VALUES ( '2026-06-15T16:15:00.378+05:30', 'NIFTY26JUNFUT', 23550, 15956226, 
	23942, 23900, 23930);
update chase_status
set current_status='SHORT',created_at='2026-11-28T15:32:00+05:30',
last_modified_At='2026-11-28T15:32:00+05:30' where id=1;