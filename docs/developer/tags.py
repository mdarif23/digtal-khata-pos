"""Bind marked content IDs to page-local reading order and link annotations."""
from io import BytesIO
from pypdf import PdfWriter
from pypdf.generic import (ArrayObject as Array, BooleanObject, DictionaryObject,
                           NameObject as Name, NumberObject as Number, TextStringObject as Text)
from model import require


def dictionary(**values):
    return DictionaryObject({Name('/'+k):v for k,v in values.items()})


def tagged(raw, structure):
    writer = PdfWriter(clone_from=BytesIO(raw))
    writer.pdf_header = '%PDF-1.7'
    def node(**values):
        return writer._add_object(dictionary(**values))

    root = node(Type=Name('/StructTreeRoot'), K=Array())
    document = node(Type=Name('/StructElem'), S=Name('/Document'), P=root, K=Array())
    root.get_object()['/K'].append(document)
    parents = []
    require(len(structure)==len(writer.pages),'Page structure mismatch')
    for page, rows in zip(writer.pages,structure):
        ref = page.indirect_reference
        contents = Array()
        page[Name('/StructParents')] = Number(len(parents))
        page[Name('/Tabs')] = Name('/S')
        parents.append(contents)
        section = node(Type=Name('/StructElem'),S=Name('/Sect'),P=document,Pg=ref,K=Array())
        document.get_object()['/K'].append(section)
        links = list(page.get('/Annots', []))
        for mcid,(role,label) in enumerate(rows):
            elem = node(Type=Name('/StructElem'),S=Name('/'+role),P=section,Pg=ref,K=Number(mcid))
            section.get_object()['/K'].append(elem)
            contents.append(elem)
            if label:
                elem.get_object()[Name('/Alt')] = Text(label)
            if role == 'Link':
                annotation = links.pop(0)
                annotation.get_object()[Name('/StructParent')] = Number(len(parents))
                annotation.get_object()[Name('/Contents')] = Text(label)
                parents.append(elem)
                target = dictionary(Type=Name('/OBJR'),Obj=annotation,Pg=ref)
                elem.get_object()[Name('/K')] = Array([Number(mcid),target])
        require(not links, 'Untagged link')
    numbers = Array()
    for i, entry in enumerate(parents):
        numbers.extend([Number(i),entry])
    root.get_object()[Name('/ParentTree')]=node(Nums=numbers)
    root.get_object()[Name('/ParentTreeNextKey')]=Number(len(parents))
    writer.root_object[Name('/MarkInfo')]=dictionary(Marked=BooleanObject(True))
    writer.root_object[Name('/StructTreeRoot')]=root
    writer.root_object[Name('/ViewerPreferences')]=dictionary(DisplayDocTitle=BooleanObject(True))
    buffer=BytesIO()
    writer.write(buffer)
    return buffer.getvalue()
