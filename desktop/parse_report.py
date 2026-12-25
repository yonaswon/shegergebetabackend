"""Validate the CNET article-summary layout before importing a control report."""
from decimal import Decimal
from hashlib import sha256
from io import BytesIO
from datetime import datetime
import json
import re
import sys
from pypdf import PdfReader

def parse(data):
    if not data.startswith(b"%PDF") or len(data)>10_000_000:
        raise ValueError("Choose a PDF up to 10 MB")
    doc = PdfReader(BytesIO(data))
    if len(doc.pages)>100:
        raise ValueError("Split this report before importing")
    pages = [page.extract_text() for page in doc.pages]
    if "Summarized By Article" not in pages[0] or "Not Void" not in pages[0]:
        raise ValueError("Expected the non-void CNET article report")
    dates = re.findall(r"\b\d{1,2}/\d{1,2}/\d{4}\b",pages[0])
    start,end = [datetime.strptime(d,"%m/%d/%Y").date().isoformat() for d in dates[:2]]
    stamps = re.findall(r"\b(\d{1,2}/\d{1,2}/\d{4} \d{1,2}:\d{2}:\d{2} [AP]M)",pages[0])
    times=[datetime.strptime(t,"%m/%d/%Y %I:%M:%S %p").isoformat() for t in stamps[:2]]
    def dec(s):
        return Decimal(s.replace(",",""))
    def cents(s):
        return int(dec(s)*100)
    rows=[]
    rowPattern = r"(P-\d+)\s+(.+?)\s+([\d,.]+)\s+([\d,.]+)\s+([\d,.]+)"
    def appendRow(value, page):
        match = re.fullmatch(rowPattern, value)
        if not match:
            raise ValueError("Unreadable item on page "+str(page))
        code,label,q,average,total = match.groups()
        rows.append(dict(page=page,code=code,label=label,qty=str(dec(q)),amount=cents(total)))
    for page,text in enumerate(pages,1):
        pending = None
        for line in text.splitlines():
            stripped = line.strip()
            if stripped.startswith("P-"):
                if pending:
                    appendRow(pending, page)
                pending = stripped
                if re.fullmatch(rowPattern, pending):
                    appendRow(pending, page)
                    pending = None
            elif pending and stripped:
                pending = pending + " " + stripped
                if re.fullmatch(rowPattern, pending):
                    appendRow(pending, page)
                    pending = None
        if pending:
            appendRow(pending, page)
    def control(label):
        return cents(re.search(re.escape(label)+r"\s+([\d,.]+)",pages[-1]).group(1))
    net,tax,gross = map(control,["Sub Total","Total Tax","Grand Total"])
    if not rows or sum(x["amount"] for x in rows)!=net or net+tax+control("Add. Charge")-control("Discount")!=gross:
        raise ValueError("Control totals do not balance. Review source pages.")
    return dict(**({"from":times[0],"to":times[1]} if len(times)==2 else {}),charge=control("Add. Charge"),discount=control("Discount"),hash=sha256(data).hexdigest(),start=start,end=end,net=net,tax=tax,gross=gross,rows=rows)

if __name__=="__main__":
    try:
        print(json.dumps(parse(sys.stdin.buffer.read())))
    except Exception as error:
        print(json.dumps({"error":str(error)}))
