// The literals of the package get their FQNs here (the literal files hold only their
// lists): their texts are under these FQNs, and they are `literal` stereotypes.
import { defineLiteral } from '@leyyo/core';
import { DocumentAggregateItems } from './document-aggregate.ts';
import { DocumentConnectionScopeItems } from './document-connection-scope.ts';
import { DocumentOpItems } from './document-op.ts';

defineLiteral(DocumentAggregateItems, 'leyyo.document.DocumentAggregate');
defineLiteral(DocumentConnectionScopeItems, 'leyyo.document.DocumentConnectionScope');
defineLiteral(DocumentOpItems, 'leyyo.document.DocumentOp');
