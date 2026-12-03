#!/usr/bin/env python3
"""No sockets: a curl protocol double with persisted credential lifecycle state."""
import json, os, pathlib, sys, hashlib, re
args=sys.argv[1:]
def arg(k): return args[args.index(k)+1]
def has(k): return k in args
root=pathlib.Path(os.environ['MOCK_ROOT']); f=root/'state.json'
s=json.loads(f.read_text()) if f.exists() else {'tokens':[], 'calls':[], 'events':[], 'seq':0}
url=args[-1]; path=url.split('/api/',1)[-1]; method=arg('--request')
headers=pathlib.Path(arg('--header')[1:]).read_text()
raw_body=pathlib.Path(arg('--data-binary')[1:]).read_bytes()
# Handle Vector Native v2 gRPC HealthCheck over mTLS (binary frame, not JSON)
if url.endswith('/vector.Vector/HealthCheck'):
    cacert_path = arg('--cacert') if has('--cacert') else None
    cacert_pem = pathlib.Path(cacert_path).read_text() if cacert_path and pathlib.Path(cacert_path).exists() else None
    is_mtls = has('--cert') and has('--key')
    s['calls'].append([method, 'vector.Vector/HealthCheck'])
    s.setdefault('grpc_calls', []).append({
        'mode': 'mtls' if is_mtls else 'anon',
        'insecure': has('--insecure'),
        'cacert': cacert_path,
        'cacert_pem': cacert_pem,
    })
    f.write_text(json.dumps(s))
    # [P0-A4] Hard fail if --insecure is EVER passed with client certs
    if (has('--cert') or has('--key')) and has('--insecure'):
        sys.stderr.write('ERROR: --insecure must never be passed on authenticated mTLS probe\n')
        sys.exit(99)
    if not is_mtls or os.getenv('MOCK_MTLS_REJECT'):
        sys.stderr.write('curl: (56) SSL alert certificate required\n')
        sys.exit(56)
    if os.getenv('MOCK_MTLS_REQUIRE_CACERT') == '1' and not has('--cacert'):
        sys.stderr.write('curl: (60) SSL certificate problem: unable to get local issuer certificate\n')
        sys.exit(60)
    if os.getenv('MOCK_MTLS_CA_ERR'):
        sys.stderr.write('curl: (60) SSL certificate problem: unable to verify\n')
        sys.exit(60)
    if has('--dump-header'):
        pathlib.Path(arg('--dump-header')).write_text('HTTP/2 200\r\ncontent-type: application/grpc\r\ngrpc-status: 0\r\n\r\n')
    pathlib.Path(arg('--output')).write_bytes(bytes.fromhex('00000000020801'))
    print('200', end='')
    sys.exit(0)
body=raw_body.decode('utf-8'); data=json.loads(body) if body else {}
status=200; result={}
is_spool=os.getenv('MOCK_NANOSPOOL')=='1'
sts=['cisco_asa','palo_alto','fortinet','cisco_ios','juniper_srx','sonicwall','pfsense','linux_syslog','f5_bigip','windows_event','windows_sysmon','linux_journald','linux_sysmon','application','routeros','apache_access']
sources=[dict(source_id='src-'+st,route_key=st,enabled=True) for st in sts if not (os.getenv('MOCK_MISSING')==st and not s.get('published'))]
if os.getenv('MOCK_DISABLED'): sources=[dict(x,enabled=False) for x in sources]
s['calls'].append([method,path])
if os.getenv('MOCK_HTTP_ERROR'): status=int(os.environ['MOCK_HTTP_ERROR'])
elif path=='capabilities': result={'edition':os.getenv('MOCK_EDITION','open'),'version':os.getenv('MOCK_VERSION','2.5.0-rc.1' if is_spool else '2.0.0'),'capabilities':{}}
elif path=='log-sources/ingest-endpoint':
    status=int(os.getenv('MOCK_ENDPOINT_STATUS','200'))
    base=os.getenv('MOCK_INGEST_BASE') or ('http://localhost:18080' if is_spool else 'https://nano.test')
    host=base.split('://',1)[1].split(':')[0]
    scheme=base.split('://',1)[0]
    hec_url=os.getenv('MOCK_HEC_URL') or (base if is_spool else 'https://'+host+':18088')
    configured = False if os.getenv('MOCK_CONFIGURED_FALSE') == '1' else bool(os.getenv('MOCK_INGEST_BASE') or is_spool)
    result={'base_url':base,'hostname':host,'scheme':scheme,'nano_https_url':base+'/ingest','otlp_logs_url':base+'/otlp/v1/logs',
            'otlp_traces_url':base+'/otlp/v1/traces','otlp_metrics_url':base+'/otlp/v1/metrics','hec_url':hec_url,
            'hec_event_url':hec_url+'/services/collector/event','hec_health_url':hec_url+'/services/collector/health',
            'configured':configured,'token_delivery':os.getenv('MOCK_DELIVERY','http' if is_spool else 'shared_volume')}
elif path=='vector-native/status':
    if is_spool or os.getenv('MOCK_VECTOR_NATIVE')=='1':
        result={'enabled':os.getenv('MOCK_VN_ENABLED','true')=='true','listen_addr':os.getenv('MOCK_VN_LISTEN','127.0.0.1:6000'),
                'server_ca_pem':os.getenv('MOCK_VN_SERVER_CA') or None,'server_not_after':'2027-01-01T00:00:00Z',
                'client_ca_count':1,'ui_client_ca_count':0,'ingest_nodes_total':1,'ingest_nodes_enabled':1,'ingest_nodes_reachable':1,'nodes':[]}
    else: status=404
elif url.endswith('/readyz'):
    if is_spool and (os.getenv('MOCK_READYZ_ONLY_18080') != '1' or ':18080/readyz' in url):
        ready=os.getenv('MOCK_READYZ_FAIL')!='1'
        status=200 if ready else 503
        result={'status':'ready' if ready else 'not_ready','ready':ready,'ingestion_paused':False,'disk_backpressured':not ready,'parsers_loaded':69}
    else: status=404
elif url.endswith('/services/collector/health'):
    result={'code':17,'text':'HEC is healthy'}
elif url.endswith('/health'):
    if is_spool and ':3002/' in url:
        result={'status':'ok','nano_ocsf':{'segments':108,'total_rows':684485,'pressure':'normal'}}
    elif is_spool:
        result={'status':'ok','ready':True,'parsers_loaded':69}
    else:
        result={'status':'ok'}
elif '/otlp/v1/' in url:
    if 'Authorization:' not in headers:
        status=401; result={'error':'unauthorized'}
    else:
        s.setdefault('ingest_urls',[]).append(url)
        token=re.search(r'Authorization: Bearer (\S+)',headers).group(1)
        cred=next(t for t in s['tokens'] if t['token_prefix']==token[:12])
        msg=json.dumps(data)
        s['events'].append({'message':msg,'metadata':{'log_source':cred['route_key'],'version':'1.10.0'},'class_uid':6003,'source_type':cred['route_key']})
        result={'partialSuccess':{}}
elif path=='setup/status': result={'initialized':True}
elif path=='ingest-tokens' and method=='GET':
    result={'tokens':s['tokens'],'sources':sources,'delivery':os.getenv('MOCK_DELIVERY','http' if is_spool else 'shared_volume'),'install_token':{'name':'install','state':'not_configured'}}
    if os.getenv('MOCK_LEGACY'): del result['sources']
elif path=='ingest-tokens' and method=='POST':
    s['seq']+=1; cid='cred-'+str(s['seq']); tok='nit_'+('%08d'%s['seq'])+'-fixture-secret'
    st=data['source_id'].removeprefix('src-')
    cred=dict(credential_id=cid,source_id=data['source_id'],route_key=st,state='active',token_prefix=tok[:12])
    s['tokens'].append(cred); result={'credential':cred,'token':tok};status=201
elif path.startswith('ingest-tokens/') and path.endswith('/revoke') and os.getenv('MOCK_REVOKE_FAIL'): status=503
elif path.startswith('ingest-tokens/'):
    cid=path.split('/')[1]; cred=next(t for t in s['tokens'] if t['credential_id']==cid)
    if path.endswith('/revoke'):
        # Assert state and artifact persisted BEFORE revocation, with replacement id/value.
        states=list(pathlib.Path(os.environ['XDG_CONFIG_HOME']).glob('nano-connect-bash/*/credentials/*/current'))
        plain=any(x.read_text().splitlines()[0]==cid for x in states)  # revoke-token, not a rotation
        if not plain: assert any(x.read_text().splitlines()[0]!=cid and x.read_text().splitlines()[0].startswith('cred-') for x in states)
        out=os.getenv('NANO_OUT_DIR')
        if out and not plain: assert (pathlib.Path(out)/'secrets'/cred['route_key']).read_text() != 'nit_'+('%08d'%int(cid.split('-')[1]))+'-fixture-secret'
        cred['state']='revoked'
    else: cred.update(source_id=data['source_id'],route_key=data['source_id'].removeprefix('src-'),state='active')
elif path=='log-sources':
    result=[dict(id=x['source_id'],name=x['route_key'],source_type='routed',enabled=x['enabled'],match_values=[x['route_key']],deployed=True) for x in sources]
elif path=='parser-repositories': result=[dict(id='repo-1',name='official',url='https://github.com/nano-rs/parsers',enabled=True)]
elif path.endswith('/parsers'): result=[dict(id='parser-1',name='routeros',file_path='network/router os#?.yaml',raw_content=('category: cloud\ntransports: [api]\n' if os.getenv('MOCK_CLOUD') else 'category: network\ntransports: [syslog]\n')+'match_values:\n  - routeros\n  - mikrotik\n'),dict(id='parser-apache',name='apache_access',raw_content='category: application\ntransports: [http]\n')]
elif '/parsers/import/' in path:
    assert 'router%20os%23%3F.yaml' in path
    result={'log_source_id':'src-routeros'}
elif path.endswith('/publish'): s['published']=True; result={'success':not bool(os.getenv('MOCK_PUBLISH_FAIL'))}
elif path.endswith('/sync/status'): result={'status':'completed','parser_count':42}
elif path.endswith('/sync'): result={}
elif path=='search':
    rows=s['events'] or json.loads(os.getenv('MOCK_RESULTS','[]'))
    if 'metadata.log_source=' in data['query'] and ' AND ' in data['query']:
        st, marker=re.fullmatch(r'metadata.log_source="([a-z0-9_-]+)" AND "([A-Za-z0-9_-]+)"',data['query']).groups()
        s['evidence_searches']=s.get('evidence_searches',0)+1
        if os.getenv('MOCK_DELAYED_EVIDENCE') and st=='palo_alto' and s['evidence_searches']==2: rows=[]
        rows=[r for r in rows if marker in json.dumps(r) and r.get('metadata',{}).get('log_source',r.get('metadata.log_source',r.get('source_type')))==st]
    result={'results':rows,'total_count':len(rows)}
elif path=='auth/login':result={'tokens':{'access_token':'fixture-jwt-secret'}}
elif path=='api-keys':result={'id':'key-1','key':'fixture-api-secret'}
elif '/services/collector/event' in path or '/ingest' in url:
    assert 'Authorization:' in headers
    s.setdefault('ingest_urls',[]).append(url)
    if 'event' in data: assert isinstance(data['event'],str), 'HEC event must be original string'
    token=re.search(r'Authorization: (?:Splunk|Bearer) (\S+)',headers).group(1)
    cred=next(t for t in s['tokens'] if t['token_prefix']==token[:12])
    if '/services/collector/event' in path:
        channel=re.search(r'X-Splunk-Request-Channel: ([0-9a-f-]+)',headers).group(1)
        assert re.fullmatch(r'[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}',channel)
        old=s.setdefault('channels',{}).setdefault(cred['route_key'],channel)
        assert old==channel, 'HEC channel changed for source'
    # Routing is token-authoritative, even when the payload claims another source.
    s['events'].append({'message':data.get('event',data.get('message')), 'metadata':{'log_source':cred['route_key'], 'ingest_credential_id':cred['credential_id']}})
    result={'text':'Success','code':0}
else: status=404
f.write_text(json.dumps(s))
pathlib.Path(arg('--output')).write_text(json.dumps(result))
print(status,end='')
