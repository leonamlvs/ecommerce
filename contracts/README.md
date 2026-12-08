# Contratos — ecommerce

**Baseline de desenho:** v0.3.0 + correções C02/C03 da v0.3.2. **Versão do contrato do receptor de risco:** 1.0.0.

Proprietário: API checkout/pedidos, webhook de pagamento e endpoint receptor de callback, eventos comerciais. Consumir API de assessments/feedback e schema de resultado do motor por versão fixada.

## Callback de risco v1

O [OpenAPI 3.1 do receptor](openapi/v1/risk-callback.openapi.json) pertence ao e-commerce e referencia o corpo publicado pelo Fraud Engine. O [snapshot de avaliações v1](vendor/fraud-engine/assessments/v1/source.json) fixa a revisão de origem e os SHA-256 do OpenAPI, do schema e das fixtures vendorizadas. Atualizar o snapshot só com uma revisão do produtor que tenha sido verificada. O build e `npm run test:contracts` usam apenas arquivos locais.

O contrato exige timestamp UTC em segundos, ID da chave e assinatura HMAC-SHA256 em hexadecimal minúsculo. A assinatura cobre o texto do timestamp, um ponto e o corpo bruto. A implementação deverá validar o vínculo, `requestId`, versão, escopo e transição após autenticar. Uma mensagem antecipada sem correspondência verificável deve ter responsabilidade persistida antes do 204 e não pode liberar captura. A autorização comercial não é inferida do código HTTP.

[Fixtures do receptor](fixtures/v1/) documentam o formato dos headers e das respostas. A assinatura da fixture é fictícia. Os testes desta fatia cobrem contrato e compatibilidade. A implementação HTTP, a assinatura real e a persistência de inbox serão verificadas na integração. Checkout, webhook de pagamento e eventos seguem nas respectivas fatias.
