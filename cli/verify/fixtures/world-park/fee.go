package main

// fee charges every started hour, up to the daily cap.
func fee(minutes int, t tariff) int {
	hours := (minutes + 59) / 60
	cents := hours * t.CentsPerHour
	if t.DailyCap > 0 && cents > t.DailyCap {
		cents = t.DailyCap
	}
	return cents
}
