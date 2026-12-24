import math


def parcel_cents(kg, rates):
    """A base fee plus a fee for every started half kilo."""
    steps = math.ceil(kg * 2)
    return rates["base_cents"] + steps * rates["per_half_kg_cents"]
