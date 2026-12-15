"""One topic per leaf. Each topic also supplies the portal's searchable page index."""
from dataclasses import dataclass
from model import GUIDES, require


@dataclass(frozen=True)
class Topic:
    group: str
    title: str
    summary: str
    blocks: tuple
    terms: str = ''


def topic(group, title, summary, *blocks, terms=''):
    require(group in GUIDES and title and summary and blocks, title)
    return Topic(group, title, summary, blocks, terms)


def section(title, text):
    return ('section', title, text)


def code(text):
    return ('code', text.strip())


def note(title, text):
    return ('note', title, text)


def flow(*labels):
    return ('flow', *labels)


def steps(*items):
    return ('steps', *items)


def link(label, path):
    return ('link', label, path)


def figure(name, caption):
    return ('figure', name, caption)


def select(guide, topics):
    selected = [t for t in topics if guide == 'complete-guide' or t.group == guide]
    require(selected and len({t.title for t in selected}) == len(selected), 'Missing or duplicate topic')
    return selected


def start():
    return topic('quick-start', 'Choose a connection',
        'Start with the system that runs your checkout. Your choice determines who sets up the store and how stock reaches buyers.',
        flow('Choose mode', 'Connect store', 'Test order', 'Review stock'),
        section('I already use WooCommerce',
                'Open Account > Integrations and choose the business that owns the inventory. Use the WooCommerce connector to import supported orders and send stock updates. Give each shop its own connection.'),
        section('A developer is building my website',
                'Choose I have a developer. Begin with sample inventory and cash on delivery. Give the developer the guide and a sandbox setup. Agree who can authorize the live connection.'),
        section('I need to receive changes in another system',
                'Use a webhook endpoint for notifications. For example, a warehouse can listen for a dispatch event. Keep one system responsible for creating each sale.'),
        note('One checkout, one order intake',
             'If WooCommerce already imports a purchase, a custom application must not submit the same order again through the Storefront API.'),
        link('Open the integrations dashboard', '/account/integrations'),
        terms='WooCommerce API business website online inventory')
