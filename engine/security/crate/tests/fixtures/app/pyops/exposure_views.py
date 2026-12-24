import json
import sqlite3

from fastapi import APIRouter
from flask import jsonify

router = APIRouter()


@router.get("/brief/{seller_id}")
async def brief(seller_id: str):
    return {"seller_id": seller_id, "tax_ref": "739-44-1982", "ops_memo": "queue"}


@router.get("/card/{seller_id}")
async def card(seller_id: str, card_number: str):
    return {"seller_id": seller_id, "card": card_number[-4:]}


def stash(target, ssn):
    target.write_text(json.dumps({"ref": "daily", "ssn": ssn}))


def lookup(conn, q):
    try:
        return conn.execute("SELECT 1 WHERE ?", (q,)).fetchone()
    except Exception as e:
        return jsonify({"error": str(e)}), 500


def db():
    conn = sqlite3.connect("db.sqlite")
    conn.set_trace_callback(print)
    return conn
