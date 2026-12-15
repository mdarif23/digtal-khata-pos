from io import BytesIO
from math import ceil
from datetime import date
import calendar
import os
from pypdf import PdfReader
from reportlab.pdfgen.canvas import Canvas
from tags import tagged
from chapters import select
from layout import A4, Page
from model import RELEASE, GUIDES, digest, require


def render(slug, chapters, revision):
    topics = select(slug, chapters)
    title, summary = GUIDES[slug]
    contents = ceil(len(topics) / 24)
    total = 1 + contents + len(topics)
    buffer = BytesIO()
    os.environ["SOURCE_DATE_EPOCH"] = str(calendar.timegm(date.fromisoformat(RELEASE["date"]).timetuple()))
    pdf = Canvas(buffer, pagesize=A4, invariant=1, pageCompression=1, lang='en')
    pdf.reading_order = []
    pdf.setTitle('ezPos | ' + title)
    pdf.setAuthor('ezPos')
    pdf.setSubject(summary)
    pdf.setCreator('ezPos Developer Library')
    pdf.setKeywords(f'English, {revision}, {RELEASE["version"]}')
    issued = date.fromisoformat(RELEASE['date'])
    month = 'Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec'.split()[issued.month-1]
    stamp = f'{issued.day:02d} {month} {issued.year}'
    info = f'Edition {RELEASE["version"]}    /    {stamp}    /    Source {revision[:12]}'
    Page(pdf, title, 1, total).cover(summary, info, slug)
    pdf.showPage()
    for i in range(contents):
        p = Page(pdf, title, i+2, total)
        if not i:
            pdf.addOutlineEntry('Contents', 'p2')
        p.contents(contents, i*24, topics[i*24:(i+1)*24])
        pdf.showPage()
    index = []
    for i, topic in enumerate(topics, start=1):
        number = i+contents+1
        p = Page(pdf, title, number, total)
        pdf.addOutlineEntry(topic.title, f'p{number}')
        p.body(topic, i)
        index.append(dict(title=topic.title, page=number, terms=topic.terms, group=topic.group))
        pdf.showPage()
    pdf.save()
    raw = tagged(buffer.getvalue(),pdf.reading_order)
    meta = dict(slug=slug, title=title, description=summary, pages=total, bytes=len(raw),
                sha256=digest(raw), file=f'ezpos-{slug}.pdf')
    validate(raw, meta, index)
    return raw, meta, index


def validate(raw, meta, index):
    doc = PdfReader(BytesIO(raw), strict=True)
    require(len(doc.pages) == meta['pages'] and len(doc.outline) == len(index)+1, 'Bad PDF navigation')
    require(len(raw) <= (10 if meta['slug'] == 'complete-guide' else
                         2 if meta['slug'] == 'quick-start' else 5)*1000000, 'File too large')
    require(doc.root_object.get('/Lang') == 'en', 'Wrong language')
    require(doc.root_object['/MarkInfo']['/Marked'], 'Missing PDF tags')
    tree = doc.root_object['/StructTreeRoot']
    parent = tree['/ParentTree']['/Nums']
    require(len(tree['/K'][0].get_object()['/K']) == len(doc.pages),'Bad reading order')
    targets = []
    for num, page in enumerate(doc.pages, 1):
        require(abs(float(page.mediabox.width)-A4[0]) < 1 and
                abs(float(page.mediabox.height)-A4[1]) < 1, 'Invalid paper size')
        elements = parent[2*page['/StructParents']+1]
        require(len(elements) == page.get_contents().get_data().count(b'/MCID '), 'Missing page tags')
        for obj in elements:
            item=obj.get_object()
            if item['/S'] in ('/Link','/Figure'):
                require(item.get('/Alt'), 'Missing alternative text')
        text = page.extract_text()
        require(len(text) > 100 and '\ufffd' not in text and not any('\u0980' <= c <= '\u09ff' for c in text),
                f'Missing or unexpected text, page {num}')
        for ref in page.get('/Annots', []):
            link = ref.get_object()
            if '/Dest' in link:
                targets.append(doc.get_page_number(link['/Dest'][0].get_object())+1)
            else:
                require(link['/A']['/URI'].startswith(RELEASE['origin']+'/'), 'Unexpected link')
    require(targets == [entry['page'] for entry in index], 'Broken contents links')
    for entry, outline in zip(index, doc.outline[1:]):
        require(doc.get_destination_page_number(outline)+1 == entry['page'], 'Broken bookmark')
